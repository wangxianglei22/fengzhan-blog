import {
	GithubError,
	authenticate,
	corsHeaders,
	handleError,
	json,
	repoFileSha,
	unauthorized,
	writeBinaryFile,
	type Env,
} from "./_shared";

/**
 * 抓取站点图标并存进仓库。
 *
 * 为什么不用 `<对方域名>/favicon.ico` 直接引用：
 * 1) 很多站点根路径没有图标，或有防盗链直接 403；
 * 2) 让访客浏览器去请求第三方域名，等于把访客 IP 递给对方；
 * 3) 国内网络访问境外站点经常拿不到图，页面就会出现破图。
 * 所以这里由后台抓一次、落库到 public/images/sites/，之后页面只从本站取图。
 */

const maxIconBytes = 256 * 1024;
const pageTimeoutMs = 6000;
const iconTimeoutMs = 8000;
const maxRedirects = 3;
const iconDir = "public/images/sites";

/** 明显的内网 / 本机地址，直接拒绝，避免被拿来探内网（SSRF）。 */
const blockedHostPatterns: RegExp[] = [
	/^localhost$/i,
	/^localhost\./i,
	/\.local$/i,
	/^::$/,
	/^::1$/,
	/^\[?::1\]?$/,
	/^0\.0\.0\.0$/,
	/^127\./,
	/^10\./,
	/^192\.168\./,
	/^169\.254\./,
	/^172\.(1[6-9]|2\d|3[01])\./,
	/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
	/^\[?f[cd][0-9a-f]{2}:/i,
	/^\[?fe80:/i,
];

const extensionByType: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/x-icon": "ico",
	"image/vnd.microsoft.icon": "ico",
	"image/ico": "ico",
	"image/bitmap": "bmp",
};

function isBlockedHost(hostname: string) {
	const host = hostname.trim().toLowerCase();
	if (!host) return true;
	return blockedHostPatterns.some((pattern) => pattern.test(host));
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

/** 手动跟跳转，每一跳都校验目标主机，避免被重定向到内网地址。 */
async function safeFetch(target: string, init: RequestInit, timeoutMs: number) {
	let current = target;
	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		let parsed: URL;
		try {
			parsed = new URL(current);
		} catch {
			throw new Error("链接格式不正确。");
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只支持 http/https 链接。");
		if (isBlockedHost(parsed.hostname)) throw new Error("不允许访问内网或本机地址。");
		const response = await fetchWithTimeout(current, { ...init, redirect: "manual" }, timeoutMs);
		if (response.status < 300 || response.status >= 400) return response;
		const location = response.headers.get("location");
		if (!location) return response;
		current = new URL(location, current).toString();
	}
	throw new Error("跳转次数过多。");
}

type IconCandidate = { url: string; score: number };

/**
 * 从 HTML 里挑出可能的图标地址，按「尺寸越大越优先、apple-touch-icon 次之」排序，
 * 最后兜底根路径的 /favicon.ico。
 */
export function pickIconUrls(html: string, pageUrl: string): string[] {
	const candidates: IconCandidate[] = [];
	const linkTagPattern = /<link\b[^>]*>/gi;
	const attributePattern = /([a-zA-Z][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
	for (const tag of html.match(linkTagPattern) ?? []) {
		const attributes: Record<string, string> = {};
		attributePattern.lastIndex = 0;
		let match: RegExpExecArray | null = attributePattern.exec(tag);
		while (match) {
			attributes[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? "").trim();
			match = attributePattern.exec(tag);
		}
		const rel = (attributes.rel || "").toLowerCase();
		const href = attributes.href || "";
		if (!href || !rel.includes("icon")) continue;
		let score = rel.includes("apple-touch-icon") ? 60 : rel.includes("shortcut") ? 85 : 75;
		const size = /(\d+)\s*[x×]\s*(\d+)/i.exec(attributes.sizes || "");
		if (size) score += Math.min(45, Math.round(Number(size[1]) / 8));
		if ((attributes.type || "").includes("svg")) score -= 50;
		try {
			candidates.push({ url: new URL(href, pageUrl).toString(), score });
		} catch {
			// 忽略解析不了的 href
		}
	}
	candidates.sort((left, right) => right.score - left.score);
	const ordered = [...new Set(candidates.map((item) => item.url))];
	let fallback = "";
	try {
		fallback = new URL("/favicon.ico", pageUrl).toString();
	} catch {
		fallback = "";
	}
	if (fallback && !ordered.includes(fallback)) ordered.push(fallback);
	return ordered;
}

async function downloadIcon(url: string) {
	const response = await safeFetch(url, { headers: { accept: "image/*,*/*;q=0.8", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" } }, iconTimeoutMs);
	if (!response.ok) return null;
	const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
	// SVG 可能内嵌脚本，存到同源再被当图片用不安全，直接跳过。
	if (!type || type.includes("svg")) return null;
	const extension = extensionByType[type] || (type.startsWith("image/") ? type.slice(6).replace(/[^a-z0-9]/g, "") : "");
	if (!extension) return null;
	const buffer = await response.arrayBuffer();
	if (!buffer.byteLength || buffer.byteLength > maxIconBytes) return null;
	return { bytes: new Uint8Array(buffer), extension };
}

function fileSafeHost(hostname: string) {
	return hostname.toLowerCase().replace(/[^a-z0-9.-]/g, "-").replace(/^-+|-+$/g, "") || "site";
}

const mimeByExtension: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	ico: "image/x-icon",
	bmp: "image/bmp",
};

/** 校验站点地址 / 图标地址，非法时直接给出响应。 */
function parseTarget(value: string): { url: URL } | { error: Response } {
	const trimmed = value.trim();
	if (!trimmed) return { error: json({ url: "", reason: "缺少 url 参数。" }, 400, corsHeaders) };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { error: json({ url: "", reason: "链接格式不正确。" }, 400, corsHeaders) };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { error: json({ url: "", reason: "只支持 http/https 链接。" }, 400, corsHeaders) };
	}
	if (isBlockedHost(parsed.hostname)) {
		return { error: json({ url: "", reason: "不允许访问内网或本机地址。" }, 400, corsHeaders) };
	}
	return { url: parsed };
}

/** 下载一个图标并落库；失败返回 null。 */
async function storeIcon(env: Env, iconUrl: string, hostname: string) {
	const downloaded = await downloadIcon(iconUrl);
	if (!downloaded) return null;
	const name = `${fileSafeHost(hostname)}.${downloaded.extension}`;
	const repoPath = `${iconDir}/${name}`;
	const publicUrl = `/images/sites/${encodeURIComponent(name)}`;
	const existing = await repoFileSha(env, repoPath);
	if (existing) return { url: publicUrl, source: iconUrl, reused: true };
	await writeBinaryFile(env, repoPath, downloaded.bytes, `抓取站点图标：${name}（来自 ${iconUrl}）`);
	return { url: publicUrl, source: iconUrl };
}

/**
 * mode=candidates：只列出对方站点声明的候选图标（不下载），给后台「选图标」用；
 * mode=preview&src=…：把某个候选图标取回来做预览（走本站，避免热链失败）；
 * mode=store&src=…：把选中的候选图标下载并存进仓库；
 * 其它：老行为，自动挑第一个能用的落库。
 */
async function handle(request: Request, env: Env) {
	if (!(await authenticate(request, env))) return unauthorized();
	const params = new URL(request.url).searchParams;
	const mode = (params.get("mode") || "auto").trim();

	if (mode === "preview" || mode === "store") {
		const parsed = parseTarget(params.get("src") || "");
		if ("error" in parsed) return parsed.error;
		if (mode === "preview") {
			const downloaded = await downloadIcon(parsed.url.toString());
			if (!downloaded) return json({ url: "", reason: "这个图标取不到（对方可能禁止外链）。" }, 404, corsHeaders);
			return new Response(downloaded.bytes, {
				status: 200,
				headers: {
					...corsHeaders,
					"content-type": mimeByExtension[downloaded.extension] || "application/octet-stream",
					"cache-control": "private, max-age=300",
				},
			});
		}
		let stored: Awaited<ReturnType<typeof storeIcon>> = null;
		try {
			stored = await storeIcon(env, parsed.url.toString(), parsed.url.hostname);
		} catch (error) {
			// 网络层面的失败（超时、403）继续试下一个；仓库写入失败要抛出去，别让后台误以为「站点没有图标」。
			if (error instanceof GithubError) throw error;
			stored = null;
		}
		if (!stored) return json({ url: "", reason: "这个图标下载失败（可能对方禁止外链，或格式不支持）。" }, 200, corsHeaders);
		return json(stored, 200, corsHeaders);
	}

	const parsed = parseTarget(params.get("url") || "");
	if ("error" in parsed) return parsed.error;

	// 1. 先读页面，找 <link rel="icon"> 这类声明
	let icons: string[] = [];
	try {
		const page = await safeFetch(parsed.url.toString(), { headers: { accept: "text/html,*/*;q=0.8", "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" } }, pageTimeoutMs);
		if (page.ok) {
			const html = (await page.text()).slice(0, 512 * 1024);
			icons = pickIconUrls(html, page.url || parsed.url.toString());
		}
	} catch {
		// 页面读不到也没关系，后面还有 /favicon.ico 兜底
	}
	if (!icons.length) {
		// 页面读不到（比如对方屏蔽了机房 IP）时，按常见路径给几个候选：
		// 后台只用 <img> 显示、点击时按「存不了就直接引用对方地址」处理，所以多给几个没有副作用，
		// 404 的那些会被前端自动剔掉。
		try {
			icons = ["/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png", "/favicon-32x32.png", "/favicon.png"].map((path) =>
				new URL(path, parsed.url.toString()).toString(),
			);
		} catch {
			icons = [];
		}
	}

	if (mode === "candidates") {
		return json(
			{ candidates: icons.map((url, index) => ({ url, label: index === 0 ? "首选" : `候选 ${index + 1}` })) },
			200,
			corsHeaders,
		);
	}

	// 2. 依次尝试下载，第一个能用的就落库
	// 兜底候选可能有 5 个，服务端最多试 3 个，别让保存等太久。
	for (const iconUrl of icons.slice(0, 3)) {
		// 单个图标下载失败（断网、403、超时）不该让整个请求失败，继续试下一个。
		let stored: Awaited<ReturnType<typeof storeIcon>> = null;
		try {
			stored = await storeIcon(env, iconUrl, parsed.url.hostname);
		} catch (error) {
			// 网络层面的失败（超时、403）继续试下一个；仓库写入失败要抛出去，别让后台误以为「站点没有图标」。
			if (error instanceof GithubError) throw error;
			stored = null;
		}
		if (stored) return json(stored, 200, corsHeaders);
	}

	return json({ url: "", reason: "没有找到可用的图标（可能站点没有图标，或图标格式不被支持）。" }, 200, corsHeaders);
}

export const onRequestGet = async (context: { request: Request; env: Env }) => {
	try {
		return await handle(context.request, context.env);
	} catch (error) {
		return handleError(error);
	}
};

export const onRequestPost = async (context: { request: Request; env: Env }) => {
	try {
		return await handle(context.request, context.env);
	} catch (error) {
		return handleError(error);
	}
};
