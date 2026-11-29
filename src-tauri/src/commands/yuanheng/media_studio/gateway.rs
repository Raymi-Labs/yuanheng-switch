use super::{profile, MediaModel, MediaRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MediaProfile {
    kind: String,
    duration: Option<Duration>,
    resolution: Option<Choice>,
    aspect_ratio: Option<Choice>,
    size: Option<Choice>,
    reference: Reference,
}

#[derive(Clone, Serialize, Deserialize)]
struct Choice {
    field: String,
    values: Vec<String>,
    default: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Duration {
    field: String,
    encoding: Encoding,
    min: u32,
    max: u32,
    #[serde(default)]
    values: Vec<u32>,
    default: u32,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Encoding {
    Number,
    String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reference {
    mode: String,
    field: Option<String>,
    #[serde(default)]
    max_count: usize,
    #[serde(default)]
    list: bool,
}

pub(super) fn catalog_model(id: &str, declaration: Option<&Value>) -> Option<MediaModel> {
    if id.is_empty() || id.chars().any(char::is_control) || id == "flow-video-veo-3.1-lite" {
        return None;
    }
    let Some(raw) = declaration else {
        return profile(id);
    };
    let spec: MediaProfile = serde_json::from_value(raw.clone()).ok()?;
    if !spec.valid() {
        return None;
    }
    Some(MediaModel {
        id: id.into(),
        kind: spec.kind.clone(),
        reference: spec.reference.mode.clone(),
        sizes: spec.frame().map(|c| c.values.clone()).unwrap_or_default(),
        durations: spec.duration.iter().map(|d| d.default).collect(),
        resolutions: spec
            .resolution
            .iter()
            .flat_map(|r| r.values.clone())
            .collect(),
        qualities: vec![],
        output_formats: vec![],
        backgrounds: vec![],
        custom_size: false,
        profile: Some(spec),
    })
}

impl MediaProfile {
    fn frame(&self) -> Option<&Choice> {
        self.aspect_ratio.as_ref().or(self.size.as_ref())
    }

    fn valid(&self) -> bool {
        if self.kind != "video" || (self.aspect_ratio.is_some() && self.size.is_some()) {
            return false;
        }
        let mut fields = HashSet::new();
        let mut claim = |field: &str| {
            let name = field.strip_prefix("metadata.").unwrap_or(field);
            name.len() <= 64
                && name.starts_with(|c: char| c.is_ascii_lowercase())
                && name
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                && !matches!(name, "prompt" | "model" | "content" | "metadata")
                && fields.insert(field.to_owned())
        };
        for c in [self.frame(), self.resolution.as_ref()]
            .into_iter()
            .flatten()
        {
            if !claim(&c.field) || !c.values.contains(&c.default) {
                return false;
            }
        }
        if let Some(d) = &self.duration {
            if !claim(&d.field)
                || d.min == 0
                || !(d.min..=d.max).contains(&d.default)
                || (!d.values.is_empty() && !d.values.contains(&d.default))
            {
                return false;
            }
        }
        let r = &self.reference;
        match r.mode.as_str() {
            "none" => r.field.is_none() && r.max_count == 0 && !r.list,
            "required" | "optional" => {
                r.field.as_deref().is_some_and(claim)
                    && r.max_count > 0
                    && (r.list || r.max_count == 1)
            }
            _ => false,
        }
    }

    pub(super) fn validate_request(&self, r: &MediaRequest) -> Result<(), String> {
        let duration_ok = match (&self.duration, r.duration) {
            (Some(d), Some(n)) => {
                (d.min..=d.max).contains(&n) && (d.values.is_empty() || d.values.contains(&n))
            }
            (None, None) => true,
            _ => false,
        };
        let resolution_ok = match (&self.resolution, &r.resolution) {
            (Some(c), Some(s)) => c.values.contains(s),
            (None, None) => true,
            _ => false,
        };
        if !duration_ok
            || !resolution_ok
            || !self
                .frame()
                .map_or(r.size.is_empty(), |c| c.values.contains(&r.size))
        {
            return Err("当前分组的视频参数规格已变化，请检查时长、分辨率和尺寸".into());
        }
        let count = usize::from(r.reference.is_some()) + r.images.len();
        if count > self.reference.max_count || (self.reference.mode == "required" && count == 0) {
            return Err("参考图数量不符合当前模型的要求".into());
        }
        Ok(())
    }

    pub(super) fn payload(&self, r: &MediaRequest) -> Value {
        let mut body = json!({"model":r.model, "prompt":r.prompt.trim()});
        let mut set = |field: &str, value: Value| {
            if let Some(name) = field.strip_prefix("metadata.") {
                body["metadata"][name] = value;
            } else {
                body[field] = value;
            }
        };
        if let (Some(d), Some(n)) = (&self.duration, r.duration) {
            set(
                &d.field,
                match d.encoding {
                    Encoding::Number => json!(n),
                    Encoding::String => json!(n.to_string()),
                },
            );
        }
        if let (Some(c), Some(s)) = (&self.resolution, &r.resolution) {
            set(&c.field, json!(s));
        }
        if let Some(c) = self.frame() {
            set(&c.field, json!(r.size));
        }
        if let Some(field) = &self.reference.field {
            let refs: Vec<_> = r.reference.iter().chain(&r.images).collect();
            if let Some(first) = refs.first() {
                set(
                    field,
                    if self.reference.list {
                        json!(refs)
                    } else {
                        json!(first)
                    },
                );
            }
        }
        body
    }
}
