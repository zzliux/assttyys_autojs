/**
 * 六道之门右上角小地图识别公共模块。
 *
 * 设计目标：
 * 1. 每个岛屿只维护“图标本身”的模板；图标出现在任意行列都用同一份模板识别，
 *    不再按节点排列、按行列位置分别取色。
 * 2. 直接扫描整块小地图：按金色像素密度找出所有图标，再按模板分类。
 * 3. 游戏用小地图图标的“亮/暗”表示能否进入：亮色 = 当前可选的下一层节点。
 *    把亮色节点按行分组，取最上面一排亮色节点（当前节点徽记在它下方），
 *    按从左到右顺序对应主地图固定选择位。
 * 4. 通用模板（鏖战/混沌/神秘）内置；各副本独有模板通过 options.extraTemplates 注入。
 *
 * 注意：本模块只做纯像素计算，不依赖 Auto.js / DOM / Node，方便离线验证。
 */

export type D6MapNodeType = '鏖战' | '混沌' | '神秘' | '宁息' | '绽放' | '淬炼' | 'unknown';

export interface D6MapImageData {
	width: number;
	height: number;
	/** RGBA，长度应为 width * height * 4 */
	data: Uint8ClampedArray | Uint8Array | number[];
}

export interface D6MapPin {
	x: number;
	y: number;
}

export interface D6MapNode {
	/** 所在行从左到右的序号（仅日志用） */
	col: number;
	x: number;
	y: number;
	type: D6MapNodeType;
	/** 命中的图标模板最大相似度 0~1 */
	score: number;
	/** 图标附近 26x26 范围内的金色像素数 */
	gold: number;
	/** 命中的模板 key（调试用） */
	template: string;
	/** 亮色 = 当前可进入；暗色 = 不可进入 */
	bright: boolean;
	/** 金色像素平均亮度，用于亮/暗判定 */
	meanLum: number;
}

export interface D6MapState {
	/** 定位针（仅单节点时识别，用于避免误点当前节点；多节点时为 null） */
	pin: D6MapPin | null;
	/** 可选节点行的平均 y（开发坐标），没有可选节点时为 -1 */
	nextRowY: number;
	/** 当前可选的亮色节点，按 x 从左到右 */
	nodes: D6MapNode[];
	/** 当前可选的下一层节点（亮色），按从左到右 */
	reachable: D6MapNode[];
}

export type D6MapSlot =
	| 'single'
	| 'two-left'
	| 'two-right'
	| 'three-left'
	| 'three-center'
	| 'three-right'
	| 'four-1'
	| 'four-2'
	| 'four-3'
	| 'four-4';

export interface D6MapChoice {
	target: D6MapNode;
	/** 目标在全部可选节点（从左到右）中的下标 */
	index: number;
	/** 可达节点数量（1/2/3/4），对应主地图的显示数量 */
	count: number;
	slot: D6MapSlot;
}

/** 24x24 灰度图标模板定义（十六进制灰度字节串） */
export interface D6RawIconTemplate {
	key: string;
	type: D6MapNodeType;
	size: number;
	/** 灰度字节的十六进制串，长度 = size*size*2 */
	data: string;
}

/** 默认小地图识别区域（1280x720 开发坐标，含边界） */
export const D6_MINIMAP_DEV_REGION = { x0: 1060, y0: 0, x1: 1270, y1: 235 } as const;

/** 小地图识别区域（开发坐标，含边界）；不同六道地图可以传自己的区域 */
export interface D6MinimapRegion {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/**
 * analyzeD6Map 的可选参数。
 * 兼容直接传 D6MinimapRegion。
 */
export interface D6MinimapOptions {
	region?: D6MinimapRegion;
	/** 亮/暗判定默认阈值 */
	brightMeanDefault?: number;
	brightMeanMin?: number;
	brightMeanMax?: number;
	/** 附加图标模板（如具体副本独有节点模板） */
	extraTemplates?: readonly D6RawIconTemplate[];
	/** 跳过当前地图不需要的模板 key，减少 NCC 次数并防误判 */
	excludeKeys?: string[];
	/** 触发 top-2 全偏移精搜的最低初筛分（低于该值直接跳过，避免纯背景假候选拖慢单帧） */
	minRefineScore?: number;
	/** 金色像素亮度下限（0 表示不限制）：在 buildGoldIntegral 与 goldCentroid 中滤除低亮度暗棕背景 */
	goldMinLum?: number;
	/** 候选中心 X 上限（开发坐标，0 表示不限制）：排除小地图区域右边缘外部亮色边框冒充候选 */
	maxCandidateX?: number;
}

/** 当前识别区域，analyzeD6Map 每次调用前按传入参数更新 */
let activeRegion: D6MinimapRegion = D6_MINIMAP_DEV_REGION;

/** 主地图固定选择位顺序，与各六道功能 OP.MAP_SLOTS 的下标一一对应 */
export const D6_MAP_SLOTS: readonly D6MapSlot[] = [
	'single',
	'two-left',
	'two-right',
	'three-left',
	'three-center',
	'three-right',
	'four-1',
	'four-2',
	'four-3',
	'four-4',
];

/** 候选图标：26x26 范围内金色像素数下限（真实图标约 160~370，路径/定位针约 60~135） */
const CANDIDATE_MIN_GOLD = 140;
/** 候选图标非极大值抑制半径（像素中心距离） */
const CANDIDATE_NMS_RADIUS = 20;
/**
 * 定位针出现的纵向范围（小地图区域高度的下 36%）。
 * 找到定位针的 findPin 与亮/暗阈值统计共用同一比例。
 */
const PIN_BAND_RATIO = 0.64;
/**
 * 图标模板单遍 NCC 的搜索半径与局部灰度块半径。
 * 候选中心来自金色像素重心，会被小地图上的路径连线/相邻光效拉偏；净佛刹实测候选中心
 * 落在图标中心上方 5px（1092,133 vs 1090,138），±3 搜不到峰，会导致强模板被判成 unknown。
 * 灰度块半径 17 → 34px，容纳 24x24 模板后正好留出 ±5。
 */
const TEMPLATE_SEARCH_RADIUS = 5;
const TEMPLATE_PATCH_HALF_SPAN = 17;
/** 亮/暗判定：金色像素平均亮度默认阈值 */
const BRIGHT_MEAN_DEFAULT = 150;
/** 亮/暗判定：自适应阈值的允许范围，避免把亮色簇内部差异误当分界 */
const BRIGHT_MEAN_MIN = 135;
const BRIGHT_MEAN_MAX = 160;
/** 亮/暗判定：亮度分布最大间隙小于该值时使用默认阈值 */
const BRIGHT_GAP_MIN = 18;
/** 当前地图使用的亮/暗与模板参数 */
let activeBrightDefault = BRIGHT_MEAN_DEFAULT;
let activeBrightMin = BRIGHT_MEAN_MIN;
let activeBrightMax = BRIGHT_MEAN_MAX;
let activeExtraTemplates: readonly D6RawIconTemplate[] | undefined;
let activeExcludeKeys: string[] | null = null;
let activeMinRefineScore = 0;
let activeGoldMinLum = 0;
let activeMaxCandidateX = 0;

/** 应用 analyzeD6Map 的区域/亮度参数（兼容直接传区域对象） */
function applyAnalyzeOptions(options?: D6MinimapOptions | D6MinimapRegion): void {
	if (options && (options as D6MinimapRegion).x0 !== undefined) {
		activeRegion = options as D6MinimapRegion;
		activeBrightDefault = BRIGHT_MEAN_DEFAULT;
		activeBrightMin = BRIGHT_MEAN_MIN;
		activeBrightMax = BRIGHT_MEAN_MAX;
		activeExtraTemplates = undefined;
		activeExcludeKeys = null;
		activeMinRefineScore = 0;
		activeGoldMinLum = 0;
		activeMaxCandidateX = 0;
		return;
	}
	const opt = (options || {}) as D6MinimapOptions;
	activeRegion = opt.region || D6_MINIMAP_DEV_REGION;
	activeBrightDefault = opt.brightMeanDefault !== undefined ? opt.brightMeanDefault : BRIGHT_MEAN_DEFAULT;
	activeBrightMin = opt.brightMeanMin !== undefined ? opt.brightMeanMin : BRIGHT_MEAN_MIN;
	activeBrightMax = opt.brightMeanMax !== undefined ? opt.brightMeanMax : BRIGHT_MEAN_MAX;
	activeExtraTemplates = opt.extraTemplates;
	activeExcludeKeys = opt.excludeKeys && opt.excludeKeys.length ? opt.excludeKeys : null;
	activeMinRefineScore = opt.minRefineScore && opt.minRefineScore > 0 ? opt.minRefineScore : 0;
	activeGoldMinLum = opt.goldMinLum && opt.goldMinLum > 0 ? opt.goldMinLum : 0;
	activeMaxCandidateX = opt.maxCandidateX && opt.maxCandidateX > 0 ? opt.maxCandidateX : 0;
}
/** 类型判定：NCC 相似度下限，低于该值记为 unknown（可能是未配置模板的变体） */
const TYPE_MIN_SCORE = 0.65;
/** 定位针颜色（亮黄色）：findPin 的像素判据 */
function isPinYellow(r: number, g: number, b: number): boolean {
	return r > 205 && g > 160 && b < 210 && r - b > 45 && g - b > 25;
}
// 岛屿图标颜色（金色，内联在 buildGoldIntegral/nodeBrightness/goldCentroid）：r > 85 && g > 65 && b < 205 && (r - b) > 18 && (g - b) > 8 && r >= g - 18

interface IconTemplate {
	key: string;
	type: D6MapNodeType;
	size: number;
	gray: Float32Array;
	/** 已按 L2 范数归一化的零均值模板 (gray - mean) / sqrt(ss)，供单遍 24x24 精搜 NCC */
	normCentered: Float32Array;
	/** 隔行隔列 12x12 下采样归一化零均值模板，供 3x3 粗搜排名（计算量降为 1/4） */
	coarseNormCentered: Float32Array;
	mean: number;
	ss: number;
}

/**
 * 公共图标模板（鏖战/混沌/神秘）：各六道地图共用，均为 24x24 灰度内部区域。
 */
const COMMON_RAW_ICON_TEMPLATES: D6RawIconTemplate[] = [
	{ key: 'aozhan_bright', type: '鏖战', size: 24, data: '212670c0474885e0f2cda65db0e2648ebbe9faccb0ebaf5f22232ecabc4e74e68d432b26a8f049263666ddfafb9b2f7123242359e8e8e44f1e1f1f25a6ef462321212b90d34539702424299ae8d249283345244cd4ee9b3437462e2a89afc161242467e6d48d75a5b7a662d6b8a0e9a475c3ad9c80aeeab6232ba3e999343e49b09acda22f2751e7acbf7e5e4446ddd9214bc9e73d22211f4da7e4381d1d1fb0c0a22d24222460e82b80e2ae262322202450db87281d3ac49337242324263bde4d81d96f23232221212876d7a08dbcba5026222121252cbd1b48ca5724242e28306a3861dbdabc315963262e212325a6d9cecc4f2b51a8bd808e2f46cad39b235cbd77bc883725ad73c3d05a4f8e63454835223dc2cea62528444e4d73723ca62480d38f3a3324212139472780d09428522b242427393fba2663cabf3126232259bd4e269acb6926849d2a26252538cc253daace632723239a872643c2c34f2440b85229292a9dc7232987bca43f25259e712540b9c48b2337b058303268c1af212332a5c78028597e36252b92bd7424255a823260b5c6852120238364ae83482827262b9cbb692422242a569abec8842121572a53bfc08445292732aeb26924273161a57444a0ab21244759aeb3b8b89c7f534ca4b283356391a8be846754a0213b89a05733469db9b1b2aaa3a4a0aeb5bcba73343f5f7e245d632f2222232b628da7a9a5a6a29f9c773d2a2a2b304b242a2624242525282b3543549ba59957312b292a2a2b2d3324242424252627292a2a2a2b73a666282a292b2c2d2c2e31' },
	{ key: 'hundun_bright', type: '混沌', size: 24, data: '1d1e1e1e1d2168ddf5e2e4e6e2e0e0e2e4e3ebbb392e3d361d1e1e1e2271e3e5e0ebd0c8c4bebfc5bed1e7e5d76e2d281c1c1d1f66e6e5dff0ab80a2cacacabb9981a8e3f2df5e211a1a1e3cb0f5dfdc718dd9f8f6f5f6f0efd68780cff1da241b1b4293ecb29d8ab2f4c5865d4b6b98d0e2e8ad7bc4eeba1b1b5db2c3919eb1f0963c1a2e611a1d4dacdcdac58ad1e51b3b74bb98909fe1aa241b1a7a571819193cb9d7d2b78edb1b597fb2b293adce2e1919198b592c1b1b1a69e2cbd18ab91c888ea484b2c987201a1a22be8e4b1d1b1b31c0ced2b9941d7f989d7ba6c6621b1a1a47dea4732a1c1c1f95d5c8cc741b6c83916ab2bf581c1c1e91e4856e301c1d1d6fd5c1d27e1f527d7d6fadb3671e1e54c7c840429d1d1d1e58d5c0c7952b2c8c7a8999938d23237fc8c7535fba1e1d1e66cebbc09f4b1e798566719fa13a1f389ac9bcc0761f214487c6b6bca481204a872a40b988b62c202a96b867232251868dbdb5bb956f512171762756a2a7913f292f2b2b386bb278b2acacb75737bd4c348987374c75a29a7c7d6d689dce727cb1acaea4342357b4482f81aa572d4755676e779ab46770a9a9a8af756b262765bf632c61a6aa85505985a28c425ca0a8a6a9a64da329272b60a88d462c366f87847d565b6891a2a0a4ab6d3c4d292827284f97a9876b4e425365838c9ba2a0a5a6672e31282a29292a2a354a74a7b4b0a9a7aba2a4a4a49e462a26282829292a2b2b2c2d2e343d4973a2a6a49e92884a2a27282726292828282934404853616e829993765a58342c2b29272727' },
	{ key: 'shenmi_bright', type: '神秘', size: 24, data: '1c2c1a1d6edecfd8dee8e6eaddd8d7d6d6d6dbdf4d1818192369215eeaeae8e1b8a2a3c2e2eed7d7d6d6d6841d171919288a82eadbb67836231d1e272f68aad7dcd7db6f1918191f3ec4ead76b29191b19181f1d1c1a266ccbd7dead3518176378dee33d1d181929467e97a2a289521d3bd8d7d5cb8f9fd4a8dd48191b3157bfe3e8dde2dbdbdd6b1925cdc7cee1e277db7f1a2465cfdab0948893adc9c9dc6b191867cfc8c7cb4cbe37184ad5e4973325222256c6c3cf5b18172da5c4cfa62a87201b2352aebfa3301b1b55c0c8c4371b1a2182c6d07a1c4a1b1b1b1b34c9cd85221d6fc5d16e1f1b1a1b52c2cb5c1c351b1b1b1b1c407262232086ceb3331c1b1b1d3bb9c07b1e311a1b1c1c1c1c1e1f1c35b4c14c1b1c1d1e2032b0bd8d23311b1c1c1d1e1d1b1b1b69da671d1c1d1f202139b0b299264d1e1c1f2323211d1a42ce73201c1d1f20212148b4b1974e71221e282c2b251e2b8e7b231f1f20202122256cb2af9f9d90292a34382f26212e402427222323232423308fb5a8b15f9b543842372b2524253187322423242526244baca9a78c2587a54d3f302623252d92742b25232325273098ada8b0491c6fb8a0452824242538b9b351262423243483aea6b26e211e6a92b29d3621212437686b322625273a8ea59dad92201e1f6370a9a2a769302c2a2726282b365ca6ae9fa18c312322234f2f66adaaad897f7566636a7a92b2a8a396632e25262525312b2b4e7080766c778b9999967f5a5c513e2726262625252a2a2b2a293537252728272c282826272726262626252424' },
];

function decodeTemplate(raw: D6RawIconTemplate): IconTemplate {
	const size = raw.size;
	const gray = new Float32Array(size * size);
	for (let i = 0; i < gray.length; i++) {
		gray[i] = parseInt(raw.data.slice(i * 2, i * 2 + 2), 16) || 0;
	}
	let sum = 0;
	for (let i = 0; i < gray.length; i++) sum += gray[i];
	const mean = sum / gray.length;
	const centered = new Float32Array(gray.length);
	let ss = 0;
	for (let i = 0; i < gray.length; i++) {
		const d = gray[i] - mean;
		centered[i] = d;
		ss += d * d;
	}
	const normCentered = new Float32Array(gray.length);
	const invNorm = ss > 1e-9 ? 1 / Math.sqrt(ss) : 0;
	for (let i = 0; i < gray.length; i++) {
		normCentered[i] = centered[i] * invNorm;
	}
	// 12x12 隔行隔列下采样模板，用于粗搜排名；精搜仍使用完整 24x24
	const halfSize = size >> 1;
	const coarseLen = halfSize * halfSize;
	const coarseRaw = new Float32Array(coarseLen);
	let coarseSum = 0;
	let ci = 0;
	for (let y = 0; y < size; y += 2) {
		const row = y * size;
		for (let x = 0; x < size; x += 2) {
			const v = gray[row + x];
			coarseRaw[ci++] = v;
			coarseSum += v;
		}
	}
	const coarseMean = coarseSum / coarseLen;
	const coarseNormCentered = new Float32Array(coarseLen);
	let coarseSs = 0;
	for (let i = 0; i < coarseLen; i++) {
		const d = coarseRaw[i] - coarseMean;
		coarseNormCentered[i] = d;
		coarseSs += d * d;
	}
	const invCoarseNorm = coarseSs > 1e-9 ? 1 / Math.sqrt(coarseSs) : 0;
	for (let i = 0; i < coarseLen; i++) {
		coarseNormCentered[i] *= invCoarseNorm;
	}
	return { key: raw.key, type: raw.type, size, gray, normCentered, coarseNormCentered, mean, ss };
}

const COMMON_ICON_TEMPLATES: IconTemplate[] = COMMON_RAW_ICON_TEMPLATES.map(decodeTemplate);
const extraTemplateCache: { raw: readonly D6RawIconTemplate[]; compiled: IconTemplate[] }[] = [];

function resolveTemplates(
	extraTemplates?: readonly D6RawIconTemplate[],
	excludeKeys?: string[] | null,
): IconTemplate[] {
	let list = COMMON_ICON_TEMPLATES;
	if (extraTemplates && extraTemplates.length) {
		let entry = extraTemplateCache.find(item => item.raw === extraTemplates);
		if (!entry) {
			entry = { raw: extraTemplates, compiled: extraTemplates.map(decodeTemplate) };
			extraTemplateCache.push(entry);
		}
		list = list.concat(entry.compiled);
	}
	if (excludeKeys && excludeKeys.length) {
		list = list.filter(tpl => excludeKeys.indexOf(tpl.key) < 0);
	}
	return list;
}

interface DevImage {
	/** 区域宽高（开发坐标） */
	w: number;
	h: number;
	/** 重采样后的 RGBA 区域；与开发尺寸一致时直接复用原缓冲 */
	rgba: Uint8ClampedArray | Uint8Array | number[];
}

interface LocalGrayPatch {
	/** 局部块左上角在开发局部坐标（相对 D6_MINIMAP_DEV_REGION）中的起点 */
	x0: number;
	y0: number;
	w: number;
	h: number;
	gray: Float32Array;
}

/**
 * 把设备截图裁剪区重采样成开发坐标区域。
 * 设备分辨率可能是 1280x720、1920x1080 等，统一按开发坐标计算，
 * 模板和列坐标无需随分辨率修改。
 *
 * 性能：
 * - 1280x720 下裁剪区本身就是 211x236，直接复用原缓冲，免掉 5 万像素拷贝；
 * - 全图不再预计算灰度，只对最终选中的 1~4 个亮节点按需提取 30x30 局部灰度。
 */
function buildDevImage(image: D6MapImageData): DevImage | null {
	const w = activeRegion.x1 - activeRegion.x0 + 1;
	const h = activeRegion.y1 - activeRegion.y0 + 1;
	const sw = image.width;
	const sh = image.height;
	if (!sw || !sh) return null;
	const data = image.data;
	if (sw === w && sh === h) {
		return { w, h, rgba: data };
	}
	const rgba = new Uint8Array(w * h * 4);
	const sxMap = new Int32Array(w);
	for (let x = 0; x < w; x++) {
		let sx = Math.floor((x + 0.5) * sw / w);
		if (sx >= sw) sx = sw - 1;
		sxMap[x] = sx * 4;
	}
	let di = 0;
	for (let y = 0; y < h; y++) {
		let sy = Math.floor((y + 0.5) * sh / h);
		if (sy >= sh) sy = sh - 1;
		const rowOffset = sy * sw * 4;
		for (let x = 0; x < w; x++) {
			const si = rowOffset + sxMap[x];
			rgba[di] = data[si] || 0;
			rgba[di + 1] = data[si + 1] || 0;
			rgba[di + 2] = data[si + 2] || 0;
			rgba[di + 3] = 255;
			di += 4;
		}
	}
	return { w, h, rgba };
}

function localIndexX(devX: number): number {
	return devX - activeRegion.x0;
}

function localIndexY(devY: number): number {
	return devY - activeRegion.y0;
}

interface GoldIntegral {
	data: Int32Array;
	w: number;
	h: number;
}

/** 金色像素积分图，用于 O(1) 查询任意位置 26x26 的金色像素数（行累加 + 内联判定） */
function buildGoldIntegral(img: DevImage): GoldIntegral {
	const w = img.w;
	const h = img.h;
	const stride = w + 1;
	const data = new Int32Array(stride * (h + 1));
	const rgba = img.rgba;
	const goldMinLum = activeGoldMinLum;
	let pi = 0;
	for (let y = 0; y < h; y++) {
		const prevRow = y * stride;
		const curRow = prevRow + stride;
		let rowGold = 0;
		for (let x = 0; x < w; x++) {
			const r = rgba[pi];
			const g = rgba[pi + 1];
			const b = rgba[pi + 2];
			pi += 4;
			if (r > 85 && g > 65 && b < 205 && r - b > 18 && g - b > 8 && r >= g - 18
				&& (!goldMinLum || (0.299 * r + 0.587 * g + 0.114 * b) >= goldMinLum)) {
				rowGold++;
			}
			data[curRow + x + 1] = data[prevRow + x + 1] + rowGold;
		}
	}
	return { data, w, h };
}

/** 节点图标的金色像素平均/最大亮度，用于判断“亮色=可进入 / 暗色=不可进入” */
function nodeBrightness(
	img: DevImage,
	devX: number,
	devY: number,
	radius = 11,
): { gold: number; mean: number } {
	const cx = localIndexX(devX);
	const cy = localIndexY(devY);
	const yStart = cy - radius < 0 ? 0 : cy - radius;
	const yEnd = cy + radius >= img.h ? img.h - 1 : cy + radius;
	const xStart = cx - radius < 0 ? 0 : cx - radius;
	const xEnd = cx + radius >= img.w ? img.w - 1 : cx + radius;
	const rgba = img.rgba;
	const w = img.w;
	let gold = 0;
	let sum = 0;
	for (let y = yStart; y <= yEnd; y++) {
		let i = (y * w + xStart) * 4;
		for (let x = xStart; x <= xEnd; x++) {
			const r = rgba[i];
			const g = rgba[i + 1];
			const b = rgba[i + 2];
			i += 4;
			if (r > 85 && g > 65 && b < 205 && r - b > 18 && g - b > 8 && r >= g - 18) {
				gold++;
				sum += 0.299 * r + 0.587 * g + 0.114 * b;
			}
		}
	}
	return { gold, mean: gold > 0 ? sum / gold : 0 };
}

/**
 * 金色像素重心：密度峰可能偏向图标的一侧，
 * 用重心把模板搜索中心拉回图标中心附近，再叠加小幅搜索。
 */
function goldCentroid(img: DevImage, devX: number, devY: number, radius = 15): { x: number; y: number } {
	const cx = localIndexX(devX);
	const cy = localIndexY(devY);
	const yStart = cy - radius < 0 ? 0 : cy - radius;
	const yEnd = cy + radius >= img.h ? img.h - 1 : cy + radius;
	const xStart = cx - radius < 0 ? 0 : cx - radius;
	const xEnd = cx + radius >= img.w ? img.w - 1 : cx + radius;
	const rgba = img.rgba;
	const w = img.w;
	const goldMinLum = activeGoldMinLum;
	let n = 0;
	let sx = 0;
	let sy = 0;
	for (let y = yStart; y <= yEnd; y++) {
		let i = (y * w + xStart) * 4;
		for (let x = xStart; x <= xEnd; x++) {
			const r = rgba[i];
			const g = rgba[i + 1];
			const b = rgba[i + 2];
			i += 4;
			if (r > 85 && g > 65 && b < 205 && r - b > 18 && g - b > 8 && r >= g - 18
				&& (!goldMinLum || (0.299 * r + 0.587 * g + 0.114 * b) >= goldMinLum)) {
				n++;
				sx += x;
				sy += y;
			}
		}
	}
	if (n === 0) return { x: devX, y: devY };
	return { x: sx / n + activeRegion.x0, y: sy / n + activeRegion.y0 };
}

/** 仅为单个候选节点提取局部灰度块（覆盖 24x24 模板与 TEMPLATE_SEARCH_RADIUS 搜索半径，默认约 34x34 像素） */
function buildNodeGrayPatch(img: DevImage, devCx: number, devCy: number, halfSpan = 15): LocalGrayPatch {
	const lcx = localIndexX(devCx);
	const lcy = localIndexY(devCy);
	const x0 = Math.max(0, lcx - halfSpan);
	const y0 = Math.max(0, lcy - halfSpan);
	const x1 = Math.min(img.w, lcx + halfSpan);
	const y1 = Math.min(img.h, lcy + halfSpan);
	const pw = Math.max(0, x1 - x0);
	const ph = Math.max(0, y1 - y0);
	const gray = new Float32Array(pw * ph);
	const rgba = img.rgba;
	const iw = img.w;
	let di = 0;
	for (let y = y0; y < y1; y++) {
		let si = (y * iw + x0) * 4;
		for (let x = x0; x < x1; x++) {
			gray[di++] = 0.299 * rgba[si] + 0.587 * rgba[si + 1] + 0.114 * rgba[si + 2];
			si += 4;
		}
	}
	return { x0, y0, w: pw, h: ph, gray };
}

/** 粗搜用隔行隔列单遍 NCC（12x12 = 144 像素，计算量为 24x24 的 1/4） */
function nccScorePatchCoarse(patch: LocalGrayPatch, tpl: IconTemplate, cx: number, cy: number): number {
	const size = tpl.size;
	const half = size >> 1;
	const ox = localIndexX(cx) - half - patch.x0;
	const oy = localIndexY(cy) - half - patch.y0;
	if (ox < 0 || oy < 0 || ox + size > patch.w || oy + size > patch.h) return -2;
	const gray = patch.gray;
	const pw = patch.w;
	const tnorm = tpl.coarseNormCentered;
	const count = half * half;
	let sum = 0;
	let sumSq = 0;
	let cov = 0;
	let ti = 0;
	for (let y = 0; y < size; y += 2) {
		let gi = (oy + y) * pw + ox;
		for (let x = 0; x < size; x += 2) {
			const v = gray[gi];
			gi += 2;
			sum += v;
			sumSq += v * v;
			cov += v * tnorm[ti++];
		}
	}
	const ss = sumSq - (sum * sum) / count;
	return ss > 1e-9 ? cov / Math.sqrt(ss) : -2;
}

/** 单遍归一化互相关（NCC）：模板已零均值且单位化，一次循环同时求 sum / sumSq / cov */
function nccScorePatch(patch: LocalGrayPatch, tpl: IconTemplate, cx: number, cy: number): number {
	const size = tpl.size;
	const half = size >> 1;
	const ox = localIndexX(cx) - half - patch.x0;
	const oy = localIndexY(cy) - half - patch.y0;
	if (ox < 0 || oy < 0 || ox + size > patch.w || oy + size > patch.h) return -2;
	const gray = patch.gray;
	const pw = patch.w;
	const tnorm = tpl.normCentered;
	let sum = 0;
	let sumSq = 0;
	let cov = 0;
	let ti = 0;
	for (let y = 0; y < size; y++) {
		let gi = (oy + y) * pw + ox;
		for (let x = 0; x < size; x++) {
			const v = gray[gi++];
			sum += v;
			sumSq += v * v;
			cov += v * tnorm[ti++];
		}
	}
	const ss = sumSq - (sum * sum) / (size * size);
	return ss > 1e-9 ? cov / Math.sqrt(ss) : -2;
}

/**
 * 定位针：小地图中唯一的亮黄色指针，位于当前节点图标正上方。
 * 只取面积最大的黄色连通块，避免把下方当前节点图标或文字算进来。
 */
function findPin(img: DevImage): D6MapPin | null {
	const regionH = activeRegion.y1 - activeRegion.y0 + 1;
	const x0 = activeRegion.x0;
	const x1 = activeRegion.x1;
	// 只在区域下方约 36% 扫描定位针，避免把上方亮金图标误当定位针
	const y0 = activeRegion.y0 + Math.floor(regionH * PIN_BAND_RATIO);
	const y1 = activeRegion.y1;
	const w = x1 - x0 + 1;
	const h = y1 - y0 + 1;
	const lx0 = x0 - activeRegion.x0;
	const ly0 = y0 - activeRegion.y0;
	const mask = new Uint8Array(w * h);
	const rgba = img.rgba;
	const iw = img.w;
	let pinPixels = 0;
	for (let y = 0; y < h; y++) {
		let si = ((ly0 + y) * iw + lx0) * 4;
		const rowOff = y * w;
		for (let x = 0; x < w; x++) {
			const r = rgba[si];
			const g = rgba[si + 1];
			const b = rgba[si + 2];
			si += 4;
			if (isPinYellow(r, g, b)) {
				mask[rowOff + x] = 1;
				pinPixels++;
			}
		}
	}
	if (pinPixels < 40) return null;
	const seen = new Uint8Array(w * h);
	let best: { n: number; sx: number; sy: number } | null = null;
	const queue = new Int32Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const start = y * w + x;
			if (!mask[start] || seen[start]) continue;
			let head = 0;
			let tail = 0;
			let n = 0;
			let sx = 0;
			let sy = 0;
			queue[tail++] = start;
			seen[start] = 1;
			while (head < tail) {
				const cur = queue[head++];
				const cx = cur % w;
				const cy = (cur / w) | 0;
				n++;
				sx += cx;
				sy += cy;
				for (let dy = -1; dy <= 1; dy++) {
					for (let dx = -1; dx <= 1; dx++) {
						if (!dx && !dy) continue;
						const nx = cx + dx;
						const ny = cy + dy;
						if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
						const idx = ny * w + nx;
						if (mask[idx] && !seen[idx]) {
							seen[idx] = 1;
							queue[tail++] = idx;
						}
					}
				}
			}
			if (!best || n > best.n) best = { n, sx, sy };
		}
	}
	if (!best || best.n < 40) return null;
	const px = best.sx / best.n + x0;
	const py = best.sy / best.n + y0;
	return { x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10 };
}

/**
 * 扫描小地图，只返回“当前可选（亮色）”的节点。
 *
 * 性能优化（Rhino 上循环与函数调用都很贵）：
 * 1. 内联金色积分图查询找候选，步长 2；
 * 2. 先算每个候选的平均亮度，只保留亮色（可进入）节点；
 * 3. 亮色节点按行分组，只取最上面一排（当前节点徽记在下方）；
 * 4. 仅对这一排按需提取 34×34 局部灰度并做单遍 NCC：
 *    先对每个模板做 5×5 粗搜（-4/-2/0/2/4）排名；若第一名高置信且领先明显，
 *    只对第一名在最佳粗搜点周围 ±1 精搜；否则对前两名做完整 ±5 精搜（跳过已算粗搜点）。
 */
function detectNodes(img: DevImage): D6MapNode[] {
	const ii = buildGoldIntegral(img);
	const iiData = ii.data;
	const iw = ii.w;
	const ih = ii.h;
	const stride = iw + 1;
	const x0 = activeRegion.x0;
	const y0 = activeRegion.y0;
	const lyMax = ih - 21;
	const lxMax = activeMaxCandidateX > 0 ? Math.min(iw - 11, activeMaxCandidateX - x0) : iw - 11;
	// 26×26 的金色像素数是有界整数。分桶保留原先同分时的扫描顺序，避免大量对象排序。
	const bucketHead = new Int32Array(26 * 26 + 1);
	const bucketTail = new Int32Array(bucketHead.length);
	const nextCandidate = new Int32Array(iw * ih + 1);
	let maxGold = 0;
	for (let ly = 20; ly <= lyMax; ly += 2) {
		const gy0 = ly > 13 ? ly - 13 : 0;
		const gy1 = gy0 + 26 < ih ? gy0 + 26 : ih;
		const rowTop = gy0 * stride;
		const rowBot = gy1 * stride;
		for (let lx = 10; lx <= lxMax; lx += 2) {
			const gx0 = lx > 13 ? lx - 13 : 0;
			const gx1 = gx0 + 26 < iw ? gx0 + 26 : iw;
			const gold = iiData[rowBot + gx1] - iiData[rowTop + gx1] - iiData[rowBot + gx0] + iiData[rowTop + gx0];
			if (gold < CANDIDATE_MIN_GOLD) continue;
			const index = ly * iw + lx + 1;
			if (bucketTail[gold]) nextCandidate[bucketTail[gold]] = index;
			else bucketHead[gold] = index;
			bucketTail[gold] = index;
			if (gold > maxGold) maxGold = gold;
		}
	}

	const picked: { x: number; y: number; gold: number }[] = [];
	for (let gold = maxGold; gold >= CANDIDATE_MIN_GOLD; gold--) {
		for (let index = bucketHead[gold]; index; index = nextCandidate[index]) {
			const x = x0 + (index - 1) % iw;
			const y = y0 + Math.floor((index - 1) / iw);
			let overlap = false;
			for (let j = 0; j < picked.length; j++) {
				const p = picked[j];
				if (Math.abs(p.x - x) <= CANDIDATE_NMS_RADIUS && Math.abs(p.y - y) <= CANDIDATE_NMS_RADIUS) {
					overlap = true;
					break;
				}
			}
			if (!overlap) picked.push({ x, y, gold });
		}
	}

	interface Candidate {
		cx: number;
		cy: number;
		gold: number;
		meanLum: number;
	}
	const all: Candidate[] = [];
	for (let i = 0; i < picked.length; i++) {
		const c = picked[i];
		const center = goldCentroid(img, c.x, c.y);
		const ccx = Math.round(center.x);
		const ccy = Math.round(center.y);
		const lum = nodeBrightness(img, ccx, ccy);
		if (lum.gold < 40) continue;
		if (activeMaxCandidateX > 0 && ccx > activeMaxCandidateX) continue;
		all.push({ cx: ccx, cy: ccy, gold: c.gold, meanLum: lum.mean });
	}
	if (all.length === 0) return [];

	// 重心回拉可能把同一图标的两个候选拉到一起（NMS 在重心之前做），
	// 这里按中心距离再合并一次，避免同一图标被当成两个节点导致行内数量/槽位错位。
	const merged: Candidate[] = [];
	all.sort((a, b) => b.gold - a.gold);
	for (let i = 0; i < all.length; i++) {
		const n = all[i];
		let dup = false;
		for (let j = 0; j < merged.length; j++) {
			if (Math.abs(merged[j].cx - n.cx) <= 24 && Math.abs(merged[j].cy - n.cy) <= 24) {
				dup = true;
				break;
			}
		}
		if (!dup) merged.push(n);
	}
	all.length = 0;
	for (let i = 0; i < merged.length; i++) all.push(merged[i]);

	// 亮/暗阈值：按候选的平均亮度分布自适应。
	// 统计样本剔除定位针所在的底部区域：定位针是亮黄色实心水滴，常常比所有节点都亮，
	// 混进样本会在它和真实节点之间造出假间隙，把阈值抬到可选节点之上（净佛刹实测：
	// 定位针 162.6 / 鏖战 141.0，阈值被抬到 151.8 → 整行判暗 → 小地图 0 节点 → 卡图）。
	// 定位针与被它压住的当前节点都在底部区域，都不可能是下一层可选目标。
	const statsBottom = activeRegion.y0
		+ Math.floor((activeRegion.y1 - activeRegion.y0 + 1) * PIN_BAND_RATIO);
	const stats = all.filter(n => n.cy < statsBottom);
	const means = (stats.length ? stats : all).map(n => n.meanLum).sort((a, b) => a - b);
	let brightThreshold = activeBrightDefault;
	let bestGap = 0;
	for (let i = 1; i < means.length; i++) {
		const gap = means[i] - means[i - 1];
		if (gap > bestGap) {
			bestGap = gap;
			brightThreshold = (means[i] + means[i - 1]) / 2;
		}
	}
	if (bestGap >= BRIGHT_GAP_MIN) {
		brightThreshold = Math.max(activeBrightMin, Math.min(activeBrightMax, brightThreshold));
	} else {
		brightThreshold = activeBrightDefault;
	}
	const bright = all.filter(n => n.meanLum >= brightThreshold);
	if (bright.length === 0) return [];

	// 亮色节点分行，只取最上面一排（下一层可选节点）
	const rows: { y: number; items: Candidate[] }[] = [];
	for (let i = 0; i < bright.length; i++) {
		const n = bright[i];
		let row = rows.filter(r => Math.abs(r.y - n.cy) <= 18)[0];
		if (!row) {
			row = { y: n.cy, items: [] };
			rows.push(row);
		}
		row.y = (row.y * row.items.length + n.cy) / (row.items.length + 1);
		row.items.push(n);
	}
	rows.sort((a, b) => a.y - b.y);
	const choiceRow = rows[0];
	choiceRow.items.sort((a, b) => a.cx - b.cx);

	// 只对这一排做局部灰度提取 + 亮色模板单遍 NCC
	const templates = resolveTemplates(activeExtraTemplates, activeExcludeKeys);
	const nodes: D6MapNode[] = [];
	// 分层粗搜（步长 2）：
	// 绝大多数节点偏移在 ±3 以内，先跑内圈 3×3（9 点）；
	// 仅当最高粗搜分 < 0.80（如净佛刹路径连线把重心拉偏 5px）时再补搜外圈 ±4（16 点），
	// 保留 ±5 防偏能力的同时把常态粗搜计算量减少 64%。
	const innerCoarseOffsets = [-2, 0, 2];
	const outerCoarsePairs = [
		[-4, -4], [-2, -4], [0, -4], [2, -4], [4, -4],
		[-4, -2], [4, -2],
		[-4, 0], [4, 0],
		[-4, 2], [4, 2],
		[-4, 4], [-2, 4], [0, 4], [2, 4], [4, 4],
	];
	for (let k = 0; k < choiceRow.items.length; k++) {
		const c = choiceRow.items[k];
		const patch = buildNodeGrayPatch(img, c.cx, c.cy, TEMPLATE_PATCH_HALF_SPAN);
		const coarseRanked: { score: number; ox: number; oy: number; template: IconTemplate }[] = [];
		for (let t = 0; t < templates.length; t++) {
			const tpl = templates[t];
			let coarseScore = -2;
			let bestOx = 0;
			let bestOy = 0;
			for (let oy = 0; oy < innerCoarseOffsets.length; oy++) {
				const dy = innerCoarseOffsets[oy];
				for (let ox = 0; ox < innerCoarseOffsets.length; ox++) {
					const dx = innerCoarseOffsets[ox];
					const score = nccScorePatchCoarse(patch, tpl, c.cx + dx, c.cy + dy);
					if (score > coarseScore) {
						coarseScore = score;
						bestOx = dx;
						bestOy = dy;
					}
				}
			}
			coarseRanked.push({ score: coarseScore, ox: bestOx, oy: bestOy, template: tpl });
		}
		coarseRanked.sort((a, b) => b.score - a.score);
		if (coarseRanked[0].score < 0.80) {
			for (let r = 0; r < coarseRanked.length; r++) {
				const item = coarseRanked[r];
				for (let p = 0; p < outerCoarsePairs.length; p++) {
					const dx = outerCoarsePairs[p][0];
					const dy = outerCoarsePairs[p][1];
					const score = nccScorePatchCoarse(patch, item.template, c.cx + dx, c.cy + dy);
					if (score > item.score) {
						item.score = score;
						item.ox = dx;
						item.oy = dy;
					}
				}
			}
			coarseRanked.sort((a, b) => b.score - a.score);
		}
		const top0 = coarseRanked[0];
		let best: { score: number; template: IconTemplate; x: number; y: number } = {
			score: -2,
			template: top0.template,
			x: c.cx,
			y: c.cy,
		};
		// 先在第一名最佳粗搜点周围 ±1（最多 9 点）做完整 24x24 精搜；
		// 若已达到高置信 (>=0.90)，直接结束，省掉其余偏移与第二名模板的全量精搜。
		const fMinDy = Math.max(-TEMPLATE_SEARCH_RADIUS, top0.oy - 1);
		const fMaxDy = Math.min(TEMPLATE_SEARCH_RADIUS, top0.oy + 1);
		const fMinDx = Math.max(-TEMPLATE_SEARCH_RADIUS, top0.ox - 1);
		const fMaxDx = Math.min(TEMPLATE_SEARCH_RADIUS, top0.ox + 1);
		for (let dy = fMinDy; dy <= fMaxDy; dy++) {
			for (let dx = fMinDx; dx <= fMaxDx; dx++) {
				const score = nccScorePatch(patch, top0.template, c.cx + dx, c.cy + dy);
				if (score > best.score) {
					best = { score, template: top0.template, x: c.cx + dx, y: c.cy + dy };
				}
			}
		}
		if (best.score < 0.90) {
			// 先在第二名模板的最佳粗搜点周围 ±1（最多 9 点）做快速精搜：
			// 混沌/宁息常落在 0.80~0.89，这样只需 9+9=18 次 NCC，避免动辄上百次全量精搜。
			let sMinDy = 0;
			let sMaxDy = -1;
			let sMinDx = 0;
			let sMaxDx = -1;
			if (coarseRanked.length > 1) {
				const top1 = coarseRanked[1];
				sMinDy = Math.max(-TEMPLATE_SEARCH_RADIUS, top1.oy - 1);
				sMaxDy = Math.min(TEMPLATE_SEARCH_RADIUS, top1.oy + 1);
				sMinDx = Math.max(-TEMPLATE_SEARCH_RADIUS, top1.ox - 1);
				sMaxDx = Math.min(TEMPLATE_SEARCH_RADIUS, top1.ox + 1);
				for (let dy = sMinDy; dy <= sMaxDy; dy++) {
					for (let dx = sMinDx; dx <= sMaxDx; dx++) {
						const score = nccScorePatch(patch, top1.template, c.cx + dx, c.cy + dy);
						if (score > best.score) {
							best = { score, template: top1.template, x: c.cx + dx, y: c.cy + dy };
						}
					}
				}
			}
			// 仅当分数仍偏低（<0.78，接近未知/边界样本）时才补跑 top-2 其余偏移兜底；
			// 调用方可通过 minRefineScore 跳过纯背景/光效假候选的全量精搜，避免单帧耗时飙升。
			if (best.score < 0.78 && best.score >= activeMinRefineScore) {
				const refineCount = Math.min(2, coarseRanked.length);
				for (let r = 0; r < refineCount; r++) {
					const tpl = coarseRanked[r].template;
					const skipMinDy = r === 0 ? fMinDy : sMinDy;
					const skipMaxDy = r === 0 ? fMaxDy : sMaxDy;
					const skipMinDx = r === 0 ? fMinDx : sMinDx;
					const skipMaxDx = r === 0 ? fMaxDx : sMaxDx;
					for (let dy = -TEMPLATE_SEARCH_RADIUS; dy <= TEMPLATE_SEARCH_RADIUS; dy++) {
						for (let dx = -TEMPLATE_SEARCH_RADIUS; dx <= TEMPLATE_SEARCH_RADIUS; dx++) {
							if (dy >= skipMinDy && dy <= skipMaxDy && dx >= skipMinDx && dx <= skipMaxDx) continue;
							const score = nccScorePatch(patch, tpl, c.cx + dx, c.cy + dy);
							if (score > best.score) {
								best = { score, template: tpl, x: c.cx + dx, y: c.cy + dy };
							}
						}
					}
					if (best.score >= 0.90) break;
				}
			}
		}
		const type: D6MapNodeType = best.score >= TYPE_MIN_SCORE ? best.template.type : 'unknown';
		// NCC 返回 -2 表示 24x24 模板放不进 30x30 局部块（候选贴边），不是有效节点
		if (best.score <= -1) continue;
		nodes.push({
			col: k,
			x: best.x,
			y: best.y,
			type,
			score: best.score,
			gold: c.gold,
			template: best.template.key,
			bright: true,
			meanLum: c.meanLum,
		});
	}
	return nodes;
}

/**
 * 识别小地图并返回当前可进入的下一层节点。
 * 返回 null 表示没有识别到亮色可选节点。
 * region 不传时使用默认区域（D6_MINIMAP_DEV_REGION）；各六道地图可传自己的区域与独有模板。
 */
export function analyzeD6Map(
	image: D6MapImageData,
	options?: D6MinimapOptions | D6MinimapRegion,
): D6MapState | null {
	applyAnalyzeOptions(options);
	if (!image || !image.data) return null;
	const img = buildDevImage(image);
	if (!img) return null;
	const nodes = detectNodes(img);
	if (nodes.length === 0) return null;
	// 定位针只用于“只有一个亮节点”时避免误点当前节点；多节点时不需要扫描
	const pin = nodes.length === 1 ? findPin(img) : null;
	// 只有当前节点亮着（没有下一层可选节点）时不要误点当前节点
	if (pin && nodes.length === 1 && Math.abs(nodes[0].y - (pin.y + 17)) <= 14) return null;
	const nextRowY = Math.round(nodes.reduce((sum, n) => sum + n.y, 0) / nodes.length);
	return {
		pin: pin || null,
		nextRowY,
		nodes,
		reachable: nodes.slice(),
	};
}

/** 暗行图标空位剪枝：24x24 中心隔行隔列 12x12 灰度方差低于该值说明是纯背景无图标（实测真实图标最小方差 396，空背景 < 144） */
const ICON_SLOT_MIN_VARIANCE = 180;

function patchCenterVariance(patch: LocalGrayPatch, cx: number, cy: number): number {
	const ox = localIndexX(cx) - 12 - patch.x0;
	const oy = localIndexY(cy) - 12 - patch.y0;
	if (ox < 0 || oy < 0 || ox + 24 > patch.w || oy + 24 > patch.h) return 0;
	const gray = patch.gray;
	const pw = patch.w;
	let sum = 0;
	let sumSq = 0;
	for (let y = 0; y < 24; y += 2) {
		let gi = (oy + y) * pw + ox;
		for (let x = 0; x < 24; x += 2) {
			const v = gray[gi];
			gi += 2;
			sum += v;
			sumSq += v * v;
		}
	}
	const mean = sum / 144;
	return sumSq / 144 - mean * mean;
}

/**
 * 在指定网格中心匹配图标，不以亮度筛候选，供六道地图读取暗行/前瞻行。
 * 先做空位灰度方差剪枝（空列 0 次 NCC），再做 12×12 粗搜 + top-2 局部精搜。
 */
export function readD6MapIcons(
	image: D6MapImageData,
	region: D6MinimapRegion,
	points: D6MapPin[],
	options?: { extraTemplates?: readonly D6RawIconTemplate[]; excludeKeys?: string[] },
): { type: D6MapNodeType; score: number }[] {
	applyAnalyzeOptions(region);
	const img = buildDevImage(image);
	if (!img) return [];
	const templates = resolveTemplates(options && options.extraTemplates, options && options.excludeKeys);
	if (templates.length === 0) {
		return points.map(() => ({ type: 'unknown' as D6MapNodeType, score: 0 }));
	}
	const coarseOffsets = [-2, 0, 2];
	return points.map(({ x, y }) => {
		const patch = buildNodeGrayPatch(img, x, y, 16);
		if (patchCenterVariance(patch, x, y) < ICON_SLOT_MIN_VARIANCE) {
			return { type: 'unknown' as D6MapNodeType, score: 0 };
		}
		const coarseRanked: { score: number; ox: number; oy: number; template: IconTemplate }[] = [];
		for (let t = 0; t < templates.length; t++) {
			const tpl = templates[t];
			let coarseScore = -2;
			let bestOx = 0;
			let bestOy = 0;
			for (let oy = 0; oy < coarseOffsets.length; oy++) {
				const dy = coarseOffsets[oy];
				for (let ox = 0; ox < coarseOffsets.length; ox++) {
					const dx = coarseOffsets[ox];
					const match = nccScorePatchCoarse(patch, tpl, x + dx, y + dy);
					if (match > coarseScore) {
						coarseScore = match;
						bestOx = dx;
						bestOy = dy;
					}
				}
			}
			coarseRanked.push({ score: coarseScore, ox: bestOx, oy: bestOy, template: tpl });
		}
		coarseRanked.sort((a, b) => b.score - a.score);
		const top0 = coarseRanked[0];
		// 实测真实暗行图标粗搜分 >= 0.496；明显低于 0.35 的背景/杂纹跳过 24x24 精搜。
		if (top0.score < 0.35) {
			return { type: 'unknown' as D6MapNodeType, score: top0.score };
		}
		let type: D6MapNodeType = 'unknown';
		let score = -1;
		const fMinDy = Math.max(-3, top0.oy - 1);
		const fMaxDy = Math.min(3, top0.oy + 1);
		const fMinDx = Math.max(-2, top0.ox - 1);
		const fMaxDx = Math.min(2, top0.ox + 1);
		for (let dy = fMinDy; dy <= fMaxDy; dy++) {
			for (let dx = fMinDx; dx <= fMaxDx; dx++) {
				const match = nccScorePatch(patch, top0.template, x + dx, y + dy);
				if (match > score) {
					type = top0.template.type;
					score = match;
				}
			}
		}
		if (score < 0.90 && coarseRanked.length > 1) {
			const top1 = coarseRanked[1];
			const sMinDy = Math.max(-3, top1.oy - 1);
			const sMaxDy = Math.min(3, top1.oy + 1);
			const sMinDx = Math.max(-2, top1.ox - 1);
			const sMaxDx = Math.min(2, top1.ox + 1);
			for (let dy = sMinDy; dy <= sMaxDy; dy++) {
				for (let dx = sMinDx; dx <= sMaxDx; dx++) {
					const match = nccScorePatch(patch, top1.template, x + dx, y + dy);
					if (match > score) {
						type = top1.template.type;
						score = match;
					}
				}
			}
			if (score < 0.78 && top0.score >= 0.42) {
				for (let r = 0; r < 2; r++) {
					const tpl = coarseRanked[r].template;
					const skipMinDy = r === 0 ? fMinDy : sMinDy;
					const skipMaxDy = r === 0 ? fMaxDy : sMaxDy;
					const skipMinDx = r === 0 ? fMinDx : sMinDx;
					const skipMaxDx = r === 0 ? fMaxDx : sMaxDx;
					for (let dy = -3; dy <= 3; dy++) {
						for (let dx = -2; dx <= 2; dx++) {
							if (dy >= skipMinDy && dy <= skipMaxDy && dx >= skipMinDx && dx <= skipMaxDx) continue;
							const match = nccScorePatch(patch, tpl, x + dx, y + dy);
							if (match > score) {
								type = tpl.type;
								score = match;
							}
						}
					}
					if (score >= 0.90) break;
				}
			}
		}
		return { type, score };
	});
}

const SLOTS_BY_COUNT: { [count: number]: readonly D6MapSlot[] } = {
	1: ['single'],
	2: ['two-left', 'two-right'],
	3: ['three-left', 'three-center', 'three-right'],
	4: ['four-1', 'four-2', 'four-3', 'four-4'],
};

/** 根据可达节点数与节点下标换算主地图固定选择位 */
export function d6MapSlotFor(count: number, index: number): D6MapSlot | null {
	const slots = SLOTS_BY_COUNT[count];
	if (!slots || index < 0 || index >= count) return null;
	return slots[index];
}

/**
 * 按优先级从可达节点中选目标，并换算成主地图固定选择位。
 * priority 未定义的节点类型按 0 处理。
 */
export function pickD6MapChoice(
	state: D6MapState,
	priority: { [key: string]: number },
): D6MapChoice | null {
	if (!state || state.reachable.length === 0) return null;
	const ordered = state.reachable.slice().sort((a, b) => a.x - b.x);
	if (ordered.length > 4) return null; // 主地图最多 4 个选择位，宁可等待也不乱点
	let target = ordered[0];
	for (let i = 1; i < ordered.length; i++) {
		const node = ordered[i];
		const p = priority[node.type] || 0;
		const tp = priority[target.type] || 0;
		if (p > tp || (p === tp && node.score > target.score + 1e-9)) {
			target = node;
		}
	}
	const index = ordered.indexOf(target);
	const count = ordered.length;
	const slot = d6MapSlotFor(count, index);
	if (!slot) return null;
	return { target, index, count, slot };
}

/** 选择位在 OP.MAP_SLOTS（六道功能 operator[].oper）中的下标 */
export function d6MapSlotIndex(slot: D6MapSlot): number {
	return D6_MAP_SLOTS.indexOf(slot);
}

/** 日志用：行内序号 */
export function d6MapColName(col: number): string {
	return ['左', '中', '右'][col] || `第${col + 1}位`;
}

let warmUpDone = false;

/**
 * 预热小地图识别。
 *
 * Rhino 首次调用 analyzeD6Map 时才编译 buildDevImage / detectNodes /
 * buildGoldIntegral / nccScore / findPin 等函数，首帧会明显慢于后续识别。
 * 这里用一张与目标区域同尺寸的合成小地图（深色背景 + 一个亮金色方块）提前跑一遍，
 * 把编译成本挪到脚本启动阶段；正式识别仍使用真实截图。
 *
 * 纯像素计算，不依赖 Auto.js，可安全在模块内调用。
 */
export function warmUpD6Map(options?: D6MinimapOptions | D6MinimapRegion): void {
	if (warmUpDone) return;
	warmUpDone = true;
	const t0 = new Date().getTime();
	const optRegion = options && ((options as D6MinimapRegion).x0 !== undefined
		? (options as D6MinimapRegion)
		: (options as D6MinimapOptions).region);
	const region = optRegion || D6_MINIMAP_DEV_REGION;
	const w = region.x1 - region.x0 + 1;
	const h = region.y1 - region.y0 + 1;
	const data = new Uint8ClampedArray(w * h * 4);
	const size = 24;
	const cx = Math.floor(w / 2);
	const cy = Math.min(60, Math.floor(h / 2));
	for (let y = cy - size / 2; y < cy + size / 2; y++) {
		for (let x = cx - size / 2; x < cx + size / 2; x++) {
			const i = (y * w + x) * 4;
			data[i] = 220;
			data[i + 1] = 180;
			data[i + 2] = 40;
			data[i + 3] = 255;
		}
	}
	const image: D6MapImageData = { width: w, height: h, data };
	try {
		// 跑两遍：第一遍触发函数编译，第二遍让热点循环进入优化
		analyzeD6Map(image, options);
		analyzeD6Map(image, options);
	} catch (e) {
		// 预热失败不影响正式识别
	}
	console.log(`[d6-map] warmup ${new Date().getTime() - t0}ms`);
}
