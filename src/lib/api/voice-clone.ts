import { invoke } from "@tauri-apps/api/core";

export interface VoiceCloneRequest {
  referenceAudioBase64: string;
  mimeType: string;
  text: string;
  instruction: string;
  consentConfirmed: boolean;
}

export interface VoiceCloneResult {
  audioBase64: string;
  mimeType: string;
  finalTextPreview: string | null;
  segments: VoiceCloneSegment[];
}

export interface VoiceCloneSegment {
  audioBase64: string;
  mimeType: string;
  text: string;
  finalTextPreview: string | null;
}

export type VoiceAccess =
  | "ready"
  | "missing"
  | "invalid"
  | "denied"
  | "unknown";
export const voiceCloneApi = {
  checkAccess(owner: string): Promise<VoiceAccess> {
    return invoke("check_desktop_catalog", { owner, voice: true });
  },
  generate(
    request: VoiceCloneRequest,
    owner: string,
  ): Promise<VoiceCloneResult> {
    return invoke("generate_yuanheng_voice_clone", { request, owner });
  },
};
