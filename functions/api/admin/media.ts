import { authenticate, corsHeaders, deleteRepoFile, handleError, json, listRepoDirectory, listRepoTree, unauthorized, type Context, type Env } from "./_shared";

const imageExtensions = ["svg", "jpg", "jpeg", "png", "gif", "webp", "avif"];
const audioExtensions = ["mp3", "m4a", "ogg", "wav", "flac", "aac"];

// 分类名就是 public/images 下的一级目录名（posts 文章配图 / diary 日记配图 / avatars 头像 / sites 网站图标 / 自定义目录）；
// images 根目录与历史 uploads 归到 others，音频统一归 audio。
const imageRoot = "public/images";
const audioRoot = "public/audio";
const legacyDirectories = new Set([imageRoot, `${imageRoot}/uploads`]);

export type MediaItem = {
	name: string;
	path: string;
	url: string;
	size: number;
	/** posts 文章配图 / avatars 头像 / sites 网站图标 / others 历史文件 / audio 音频 */
	category: string;
};

type MediaPayload = { images: MediaItem[]; audio: MediaItem[] };

function extensionOf(name: string) {
	return name.toLowerCase().split(".").pop() || "";
}

/** public/images/uploads/a.png → /images/uploads/a.png */
function publicUrl(repoPath: string) {
	return `/${repoPath.replace(/^public\//, "")}`;
}

function categoryOf(repoPath: string) {
	const relative = repoPath.slice(imageRoot.length + 1);
	const slash = relative.lastIndexOf("/");
	const directory = slash < 0 ? "" : relative.slice(0, slash);
	if (!directory) return "others";
	if (legacyDirectories.has(`${imageRoot}/${directory}`)) return "others";
	return directory;
}

function nameOf(repoPath: string) {
	return repoPath.slice(repoPath.lastIndexOf("/") + 1);
}

/** 用整棵树一次性算好图片与音频（一次 GitHub 往返）。 */
function collectFromTree(tree: Array<{ path: string; type: string; size: number }>): MediaPayload {
	const images: MediaItem[] = [];
	const audio: MediaItem[] = [];
	for (const entry of tree) {
		if (entry.type !== "blob") continue;
		if (entry.path.startsWith(`${imageRoot}/`)) {
			const name = nameOf(entry.path);
			if (!imageExtensions.includes(extensionOf(name))) continue;
			images.push({ name, path: entry.path, url: publicUrl(entry.path), size: entry.size, category: categoryOf(entry.path) });
		} else if (entry.path.startsWith(`${audioRoot}/`)) {
			const name = nameOf(entry.path);
			if (!audioExtensions.includes(extensionOf(name))) continue;
			audio.push({ name, path: entry.path, url: publicUrl(entry.path), size: entry.size, category: "audio" });
		}
	}
	const byName = (left: MediaItem, right: MediaItem) => left.name.localeCompare(right.name, "zh-Hans-CN");
	return { images: images.sort(byName), audio: audio.sort(byName) };
}

/** 回退方案：树接口不可用时逐目录列举（请求多但稳）。 */
async function collect(env: Env, directories: string[], extensions: string[], fallbackCategory: string): Promise<MediaItem[]> {
	const seen = new Set<string>();
	const items: MediaItem[] = [];
	const listings = await Promise.all(directories.map((directory) => listRepoDirectory(env, directory)));
	directories.forEach((directory, index) => {
		const folderName = directory.slice(directory.lastIndexOf("/") + 1);
		const category = legacyDirectories.has(directory) ? fallbackCategory : folderName || fallbackCategory;
		for (const entry of listings[index]) {
			if (entry.type !== "file") continue;
			if (!extensions.includes(extensionOf(entry.name))) continue;
			if (seen.has(entry.path)) continue;
			seen.add(entry.path);
			items.push({ name: entry.name, path: entry.path, url: publicUrl(entry.path), size: entry.size, category });
		}
	});
	return items.sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN"));
}

async function imageDirectoriesOf(env: Env): Promise<string[]> {
	const root = await listRepoDirectory(env, imageRoot);
	return [imageRoot, ...root.filter((entry) => entry.type === "dir").map((entry) => `${imageRoot}/${entry.name}`)];
}

async function readMediaViaRest(env: Env): Promise<MediaPayload> {
	const [images, audio] = await Promise.all([
		collect(env, await imageDirectoriesOf(env), imageExtensions, "others"),
		collect(env, [audioRoot], audioExtensions, "audio"),
	]);
	return { images, audio };
}

type MediaCacheEntry = { at: number; data: MediaPayload };
const mediaCache = new Map<string, MediaCacheEntry>();
const MEDIA_CACHE_TTL = 60_000;

/** 上传/删除之后清一下，别让素材库显示旧列表。 */
export function invalidateMediaCache() {
	mediaCache.clear();
}

/** 同一个 Worker 实例内缓存一分钟：切来切去的后台不用每次都打 GitHub。 */
async function readMedia(env: Env, fresh: boolean): Promise<MediaPayload> {
	const cacheKey = "media";
	const cached = mediaCache.get(cacheKey);
	const now = Date.now();
	if (!fresh && cached && now - cached.at < MEDIA_CACHE_TTL) return cached.data;
	let data: MediaPayload;
	const tree = await listRepoTree(env);
	if (tree) {
		data = collectFromTree(tree);
	} else {
		data = await readMediaViaRest(env);
	}
	mediaCache.set(cacheKey, { at: now, data });
	return data;
}

/** GET /api/admin/media?fresh=1 —— 列出仓库里已上传的图片与音频，供素材库和管理界面引用。 */
export const onRequestGet = async ({ request, env }: Context) => {
	if (!(await authenticate(request, env))) return unauthorized();
	try {
		const fresh = new URL(request.url).searchParams.get("fresh") === "1";
		const data = await readMedia(env, fresh);
		return json(data, 200, { ...corsHeaders, "cache-control": "private, max-age=10" });
	} catch (error) {
		return handleError(error);
	}
};

/**
 * DELETE /api/admin/media?path=public/images/uploads/a.png
 * 只允许删除 public/images 与 public/audio 下的文件，其它路径一律拒绝。
 */
export const onRequestDelete = async ({ request, env }: Context) => {
	if (!(await authenticate(request, env))) return unauthorized();
	try {
		const raw = new URL(request.url).searchParams.get("path") || "";
		const target = decodeURIComponent(raw).trim().replace(/^\/+/, "");
		if (!target) return json({ error: "请指定要删除的文件。" }, 400, corsHeaders);
		if (target.includes("..") || target.includes("\\")) {
			return json({ error: "文件路径不合法。" }, 400, corsHeaders);
		}
		if (!/^public\/(images|audio)\/[\p{L}\p{N}._() /-]+$/u.test(target)) {
			return json({ error: "只能删除 public/images 或 public/audio 下的文件。" }, 400, corsHeaders);
		}
		const name = target.split("/").pop() || target;
		const deleted = await deleteRepoFile(env, target, `删除素材：${name}`);
		if (!deleted) return json({ error: "文件不存在或已被删除。" }, 404, corsHeaders);
		invalidateMediaCache();
		return json({ deleted: true }, 200, corsHeaders);
	} catch (error) {
		return handleError(error);
	}
};
