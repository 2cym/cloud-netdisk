/**
 * 上游（B2）读取失败 → 对外错误响应的统一映射。
 *
 * 为什么需要它：
 * 旧实现把上游任何非 2xx/206 一律映射成 `404 object_missing`。
 * 于是当 B2 因为**每日配额触顶**返回
 * `403 AccessDenied: Cannot download file, download bandwidth or
 * transaction (Class B) cap exceeded` 时，用户和运维看到的都是
 * 「文件不存在」——而文件其实好好的，只是今天的额度用完了。
 * 排障方向会被完全带偏（去查文件丢失，而不是查配额）。
 *
 * 这里把两件事彻底分开：
 * - **对象真的没了**（404）→ 404 `object_missing`，语义不变；
 * - **存储服务拒绝 / 故障**（401/403/429/5xx…）→ 5xx + 明确错误码，
 *   客户端可重试，运维一眼能看出是配额、凭据还是上游故障。
 *
 * 安全约束：
 * - **不透传上游响应体**。B2 的错误 XML 里带 bucket / key / 资源路径，
 *   直接回给客户端等于泄露存储布局；只回传归一化后的 `reason` 枚举值。
 * - 不回传任何凭据、上游 header。
 */

/** 对外错误码（机器可读） */
export type UpstreamFailureKind =
  /** 404：对象确实不存在（或已被删除） */
  | "object_missing"
  /** 403：上游拒绝本次读取（配额触顶 / 访问被拒） */
  | "upstream_denied"
  /** 401：上游拒绝了服务端凭据 */
  | "upstream_unauthorized"
  /** 429：上游限流 */
  | "upstream_throttled"
  /** 5xx：上游故障 */
  | "upstream_unavailable"
  /** 其它非预期状态码 */
  | "upstream_error";

export type UpstreamFailure = {
  /** 对外 HTTP 状态码 */
  status: number;
  /** 对外错误码 */
  error: UpstreamFailureKind;
  /** 对外说明（人类可读，不含内部细节） */
  message: string;
  /** 细分原因（枚举值，不含内部细节） */
  reason: string;
  /** 上游原始状态码 */
  upstreamStatus: number;
};

/**
 * 把上游状态码映射成对外的失败描述。
 *
 * 状态码选择原则：
 * - 只有「对象确实不存在」才回 404，其余一律 5xx——
 *   上游故障不是用户的文件问题，回 5xx 才能让客户端正确重试。
 * - 403（配额触顶是每日重置的临时状态）→ **503**，语义是「稍后重试」。
 * - 5xx / 401 → **502**，语义是「上游坏了或我们的凭据不对」，属于服务端问题。
 */
export function classifyUpstreamFailure(status: number, bodyText = ""): UpstreamFailure {
  const body = bodyText.toLowerCase();

  if (status === 404) {
    return {
      status: 404,
      error: "object_missing",
      message: "文件不存在或已被删除",
      reason: body.includes("nosuchkey") ? "no_such_key" : "not_found",
      upstreamStatus: status,
    };
  }

  if (status === 403) {
    // 真实 B2 的配额触顶报文里含 "cap exceeded"：
    //   403 AccessDenied: Cannot download file, download bandwidth or
    //   transaction (Class B) cap exceeded. See the Caps & Alerts page...
    const quota = body.includes("cap exceeded") || body.includes("capexceeded");
    return {
      status: 503,
      error: "upstream_denied",
      message: quota
        ? "存储服务今日下载额度可能已用尽，请稍后重试"
        : "存储服务拒绝了本次读取，请稍后重试",
      reason: quota ? "quota_cap_exceeded" : "access_denied",
      upstreamStatus: status,
    };
  }

  if (status === 401) {
    return {
      status: 502,
      error: "upstream_unauthorized",
      message: "存储服务拒绝了服务端访问凭据",
      reason: "invalid_credentials",
      upstreamStatus: status,
    };
  }

  if (status === 429) {
    return {
      status: 503,
      error: "upstream_throttled",
      message: "存储服务正在限流，请稍后重试",
      reason: "throttled",
      upstreamStatus: status,
    };
  }

  if (status >= 500) {
    return {
      status: 502,
      error: "upstream_unavailable",
      message: "存储服务暂时不可用，请稍后重试",
      reason: "upstream_5xx",
      upstreamStatus: status,
    };
  }

  return {
    status: 502,
    error: "upstream_error",
    message: "存储服务返回了非预期响应",
    reason: `unexpected_status_${status}`,
    upstreamStatus: status,
  };
}

/**
 * 上游读取失败 → 对外 JSON 错误响应。
 *
 * 会读取上游响应体用于**分类**（识别配额触顶），但**绝不回传**：
 * B2 的错误报文里含 bucket / key 等内部信息。
 */
export async function upstreamFailureResponse(upstream: Response): Promise<Response> {
  const bodyText = await upstream.text().catch(() => "");
  const failure = classifyUpstreamFailure(upstream.status, bodyText);
  return new Response(
    JSON.stringify({
      error: failure.error,
      message: failure.message,
      reason: failure.reason,
      upstreamStatus: failure.upstreamStatus,
    }),
    {
      status: failure.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // 错误响应同样不能被任何中间层留存（私有文件路径）
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
