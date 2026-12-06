import {
	authenticate,
	corsHeaders,
	GithubError,
	handleError,
	json,
	repoFileSha,
	unauthorized,
	writeBinaryFile,
	type Context,
} from "./_shared";
import { invalidateMediaCache } from "./media";

/**
 * 上传本地图片到仓库，目录与文件名都可以自定义。
 * 用法：POST /api/admin/images（multipart/form-data，字段 file；可选 folder、filename）
 *   folder   要存到 public/images 下的哪个文件夹，可以多级（如 diary/2026），不存在会自动新建
 *   filename 自定义文件名主干（不含扩展名），留空则用原文件名；扩展名始终取自上传文件本身
 * 返回 { uploaded, name, url }，url 可以直接写进 Markdown 或封面地址。
 */
const allowedExtensions = ["jpg", "jpeg", "png", "gif", "webp", "avif"];
// 图片超过 20 MiB 已经明显拖慢页面，这里比 Cloudflare Pages 的 25 MiB 硬上限更严。
const maxImageBytes = 20 * 1024 * 1024;
// 未指定目录时落到文章配图；其它用途（日记配图、头像、网站图标）由前端传 folder。
const defaultFolder = "posts";
// 最多三层，避免有人把整棵目录树搬进仓库。
const maxFolderDepth = 3;

/** 清掉路径分隔符与特殊符号，只留文字、数字和少量安全符号。 */
function sanitizeSegment(value: string) {
	return value
		.replace(/[\\/]/g, "_")
		.replace(/[^\p{L}\p{N}._() -]/gu, "_")
		.replace(/^\.+/, "")
		.trim();
}

/** "diary/2026 " → "diary/2026"；非法输入回落到默认目录。 */
function resolveFolder(raw: string) {
	const parts = String(raw || "")
		.split("/")
		.map((part) => sanitizeSegment(part))
		.filter(Boolean)
		.slice(0, maxFolderDepth);
	return parts.length ? parts.join("/") : defaultFolder;
}

function fail(message: string, status = 400) {
	return json({ error: message }, status, corsHeaders);
}

export const onRequestPost = async ({ request, env }: Context) => {
	if (!(await authenticate(request, env))) return unauthorized();
	try {
		if (!(request.headers.get("content-type") || "").includes("multipart/form-data")) {
			return fail("请用表单方式上传图片。");
		}
		const form = await request.formData();
		const folder = resolveFolder(String(form.get("folder") || form.get("category") || defaultFolder));
		const uploadDir = `public/images/${folder}`;
		const wantedName = sanitizeSegment(String(form.get("filename") || "").replace(/\.[^.]*$/, ""));
		const upload = form.get("file");
		if (!upload || typeof upload !== "object" || !("arrayBuffer" in upload) || !("name" in upload)) {
			return fail("请选择一张图片。");
		}
		const file = upload as File;
		const originalName = file.name.normalize("NFC").trim();
		// 只保留文字、数字和少量安全符号，其他字符一律替换掉，避免路径穿越和奇怪文件名。
		const safeOriginal = sanitizeSegment(originalName.replace(/\.[^.]*$/, ""));
		const originalExtension = originalName.toLowerCase().split(".").pop() || "";
		const safeName = `${wantedName || safeOriginal || "image"}.${originalExtension}`;
		const extension = safeName.toLowerCase().split(".").pop() || "";
		// 故意不接受 svg：SVG 可以内嵌脚本，和站点同源会有 XSS 风险。
		if (!safeName || !allowedExtensions.includes(extension)) {
			return fail("仅支持 jpg、jpeg、png、gif、webp、avif 图片。");
		}
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (!bytes.length) return fail("图片文件不能为空。");
		if (bytes.byteLength > maxImageBytes) {
			return json(
				{
					error: `图片文件 ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MiB，超过 20 MiB 上限。请压缩或转成 WebP 后再上传。`,
				},
				413,
				corsHeaders,
			);
		}
		const dotIndex = safeName.lastIndexOf(".");
		const base = dotIndex > 0 ? safeName.slice(0, dotIndex) : safeName;
		const suffix = dotIndex > 0 ? safeName.slice(dotIndex) : "";
		// 同名文件不覆盖：GitHub 对「已存在但没给 sha」的 PUT 返回的是 422（不是 409），
		// 所以先查一遍是否已存在，存在就自动加序号，绝不覆盖已有图片。
		for (let attempt = 0; attempt < 20; attempt += 1) {
			const name = attempt === 0 ? safeName : `${base}-${attempt + 1}${suffix}`;
			const target = `${uploadDir}/${name}`;
			if (await repoFileSha(env, target)) continue;
			try {
				await writeBinaryFile(env, target, bytes, `上传图片：${folder}/${name}`);
				invalidateMediaCache();
				return json({ uploaded: true, name, folder, url: `/images/${folder.split("/").map(encodeURIComponent).join("/")}/${encodeURIComponent(name)}` }, 201, corsHeaders);
			} catch (error) {
				if (error instanceof GithubError && (error.status === 409 || error.status === 422)) continue;
				throw error;
			}
		}
		return fail("同名图片过多，请修改文件名后重试。", 409);
	} catch (error) {
		return handleError(error);
	}
};
