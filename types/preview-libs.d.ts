declare module "jschardet" {
  export interface DetectResult {
    encoding: string | null;
    confidence: number;
  }
  export function detect(buffer: string | Uint8Array): DetectResult;
  const _default: { detect: typeof detect };
  export default _default;
}

declare module "mammoth" {
  export interface MammothMessage {
    type: string;
    message: string;
  }
  export interface MammothResult {
    value: string;
    messages: MammothMessage[];
  }
  export interface MammothInput {
    arrayBuffer: ArrayBuffer;
    buffer?: never;
    path?: never;
  }
  export function convertToHtml(
    input: MammothInput,
    options?: Record<string, unknown>,
  ): Promise<MammothResult>;
  const _default: { convertToHtml: typeof convertToHtml };
  export default _default;
}
