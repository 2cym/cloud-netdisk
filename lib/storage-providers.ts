/**
 * 免绑卡 / 免费额度的 S3 兼容对象存储服务商预设。
 * 切换服务商时前端自动填充 Endpoint 与 Region，用户只需填 Access Key / Secret Key。
 */
export type S3Provider = {
  id: string;
  name: string;
  /** 空字符串表示需要用户自行填写（自定义） */
  endpoint: string;
  region: string;
  /** 提示文案，说明该服务商的Endpoint规则或额度 */
  hint?: string;
};

export const S3_PROVIDERS: S3Provider[] = [
  {
    id: "b2",
    name: "Backblaze B2（默认）",
    endpoint: "https://s3.us-west-004.backblazeb2.com",
    region: "us-west-004",
    hint: "免费 10GB 存储",
  },
  {
    id: "filebase",
    name: "Filebase",
    endpoint: "https://s3.filebase.com",
    region: "us-east-1",
    hint: "免费 5GB 存储",
  },
  {
    id: "tigris",
    name: "Tigris",
    endpoint: "https://t3.storage.dev",
    region: "auto",
    hint: "全球加速，按量计费",
  },
  {
    id: "obsidio",
    name: "Obsidio（12GB）",
    endpoint: "https://s3.obsidio.com",
    region: "us-east-1",
    hint: "免费 12GB 存储",
  },
  {
    id: "upstash",
    name: "Upstash Blob",
    endpoint: "https://<region>.upstash.io",
    region: "auto",
    hint: "需把 <region> 替换为控制台给出的实际区域",
  },
  {
    id: "custom",
    name: "自定义 S3",
    endpoint: "",
    region: "",
    hint: "手动填写 Endpoint 与 Region",
  },
];

export const DEFAULT_PROVIDER = S3_PROVIDERS[0];

export function providerOf(id: string): S3Provider {
  return S3_PROVIDERS.find((p) => p.id === id) ?? DEFAULT_PROVIDER;
}

/** Endpoint 里含占位符（如 Upstash 的 <region>），需要用户补全 */
export function needsEndpointEdit(endpoint: string): boolean {
  return endpoint.includes("<");
}
