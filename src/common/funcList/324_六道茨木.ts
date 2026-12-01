import { IFuncOrigin, IFuncOperatorOrigin, IFuncOperator } from '@/interface/IFunc';
import { Script } from '@/system/script';
import {
	analyzeD6CIMap,
	pickD6CIMapChoice,
	pickD6CIMapChoiceByIndex,
	pickD6CIRouteIndex,
	planD6CIHuanxi,
	d6ciMapSlotIndex,
	d6ciMapColName,
	D6CI_MINIMAP_DEV_REGION,
	warmUpD6CIMap,
	D6CIMapState,
} from '@/common/d6ciMap';
import { bitmapToImageData } from '@/common/autoSelectBitmap';
import { createD6BlessingOperator, D6_BLESSING_COLOR_SIMILAR } from '@/common/d6Blessing';

// const normal = -1; //定义常量
const left = 0;
const center = 1;
const right = 2;

/**
 * 六道茨木（净佛刹速刷）
 * ============================================================================
 * 流程：
 *   1. 入口（左上「净佛刹」）→ 右下「开启」
 *   2. 「请从下列列表中选择1名试炼式神」→ 默认已选中，直接点右下「确定」
 *   3. 「请从下列列表中拖动式神上阵」→ 右下「开启 x60」
 *   4. 法器三选一 → 固定选最左「金刚杵」
 *   5. 初始技能三选一 → 固定选最右「大妖威势」
 *   6. 主地图：3D 竖排节点名称识别 + 小地图两步选路/兜底，满足条件时点「唤息 300」召唤宁息
 *   7. 岛屿处理：
 *      - 鏖战：选怪 → 右下「挑战」
 *      - 混沌：宝匣直接「离开」，精英选怪 → 右下「挑战」
 *      - 宁息：商店直接「离开」，回血面板点空白关闭（余额不足弹窗秒点「进入」）
 *      - 神秘：点左上返回（不仿造/不转换）
 *      - 淬炼：右下「离开」（不赌；战斗确认弹窗兜底点「取消」）
 *   8. 战后 4 张卡 → 固定点第 4 张「万相之赐」的「选择」（不刷新、不选 buff）
 *   9. 首领「破魔伏诛」→ 右下「挑战」
 *  10. 结算双倍掉落（「使用万相赐福」）、获得奖励面板与通关统计 → 点空白关闭并衔接下一局
 * ============================================================================
 */

// ===================== 一、常量配置 =====================

// 主地图识别轮询间隔与点击冷却：用冷却防止同一节点被连点。
const D6I_MAP_POLL_MS = 700;
const D6I_MAP_CLICK_COOLDOWN_MS = 2500;
// 同一段连续点标签 N 次仍没离开地图，就强制走一次小地图兜底，而不是一直点同一个标签。
const D6I_LABEL_RETRY_BEFORE_FALLBACK = 3;
// 本局内连续这么久没有任何命中/有效点击，停止脚本并提示。
const D6I_STUCK_TIMEOUT_MS = 120000;
/**
 * 每个槽位的候选点击点（开发坐标，绝对位置）。
 * 净佛刹主地图的节点标签会随布局/岛屿大小偏移（实测三节点行居中标签 x 在 650~735、
 * 右标签 x 在 945~1042），单一固定矩形会点空。每次点击失败后轮询下一个候选点。
 * 候选点都取在竖排名称文字附近（点岛屿平台/水面无效）。
 */
const D6I_SLOT_CANDIDATES: { [key: string]: number[][] } = {
	single: [[645, 430], [625, 430], [620, 390], [665, 460], [650, 340], [390, 430], [915, 490], [900, 450]],
	'two-left': [[390, 430], [470, 380], [400, 500], [430, 340]],
	'two-right': [[900, 490], [915, 490], [805, 350], [865, 380], [930, 420], [835, 420]],
	'three-left': [[282, 390], [282, 325], [280, 435]],
	'three-center': [[735, 420], [650, 325], [690, 370], [650, 460]],
	'three-right': [[1042, 380], [945, 325], [1000, 420], [1050, 330]],
	'four-1': [[215, 465], [215, 405]],
	'four-2': [[477, 585], [477, 525]],
	'four-3': [[897, 595], [897, 535]],
	'four-4': [[1030, 495], [1030, 435]],
};
// 离开岛屿/选卡/开局选技能后等镜头稳定，再用同一张新帧确认地图、读图和点击。
// v21 221 局实测：chaos_chest 850ms 偏紧（包揽全部 6 shift / 2 streak=2 / 14 label_miss），回调至 1050ms；
// mystery(1259次 0 shift/1 settle) 与 ningxi_shop(477次 0 shift/1 settle) 余量充足，各再收紧 150ms。
const D6I_MAP_RETURN_CLICK_MIN_MS = 950;
const D6I_MAP_RETURN_MIN_MS_BY_SOURCE: { [source: string]: number } = {
	start_skill: 700,
	mystery: 600,
	ningxi: 850,
	chaos_chest: 1050,
	quenlian: 1050,
	card: 950,
	ningxi_shop: 850,
};
// 小地图为 2D UI，早于 3D 镜头停稳切到新行：在这些时刻预读小地图，把 ~125ms 的计算重叠进回图等待。
// 醒来后扫 3D 标签若发现与预读小地图不一致，当场重读一次小地图自愈。
const D6I_MAP_RETURN_READ_MIN_MS_BY_SOURCE: { [source: string]: number } = {
	start_skill: 450,
	mystery: 450,
	ningxi: 600,
	chaos_chest: 750,
	quenlian: 750,
	card: 700,
	ningxi_shop: 650,
};
// 回图后小地图持续读不出（如跑马灯遮挡/亮度异常）时，超宽限放行给 3D 标签找色，防止卡死 120s。
const D6I_MAP_RETURN_NULL_GRACE_MS = 1600;
// 回图首点前复找原标签邻域。发现移动时先原地短重试等停稳，避免退回主循环再读一次小地图。
const D6I_MAP_LABEL_VERIFY_WINDOW_MS = 1200;
const D6I_MAP_LABEL_VERIFY_RADIUS = 24;
const D6I_MAP_LABEL_SHIFT_RETRIES = 3;
const D6I_MAP_LABEL_SHIFT_POLL_MS = 150;
const D6I_HUANXI_TIMEOUT_MS = 6000;
// 唤息等待期间若被外部功能（如 003 悬赏协作）打断，允许顺延超时窗口，但总等待不超过上限。
const D6I_HUANXI_MAX_WAIT_MS = 30000;
const D6I_HUANXI_STABLE_MS = 350;
// 唤息确认后优先用 3D「宁息」标签做跨帧稳定快确认，避免 3→4 节点小地图偶发 unknown 超时 6s。
// v19b 实测：confirm 后 1586~1791ms 虽 3D 标签已停稳但客户端仍在输入锁定期（0/31 命中，触发 3.1s 冷却）；
// confirm 后 >=2436ms 全部 45/45 一击即中。因此设 2450ms 解锁门限，并顺延小地图兜底至 3500ms 避免抢跑。
const D6I_HUANXI_LABEL_MIN_CONFIRM_MS = 2450;
const D6I_HUANXI_LABEL_STABLE_MS = 160;
const D6I_HUANXI_LABEL_RADIUS = 14;
const D6I_HUANXI_MAP_FALLBACK_MS = 3500;
const D6I_HUANXI_CONFIRM_RETRY_MS = 800;
const D6I_HUANXI_CONFIRM_ATTEMPTS = 3;
const D6I_HUANXI_OCR_ATTEMPTS = 2;
// 点唤息后弹窗约 200~350ms 出现：原地短轮询确认，省掉回主循环等待的 loopDelay。
const D6I_HUANXI_CONFIRM_POLL_TRIES = 6;
const D6I_HUANXI_CONFIRM_POLL_MS = 90;
// 点进宁息后若万相铃不足会弹出「是否仍要进入宁息之屿？」：原地短轮询秒点「进入」，
// 不弹窗时检查完全重叠在 ~2.26s 的进商店加载动画里（零额外耗时）。
const D6I_NINGXI_ENTER_POLL_TRIES = 4;
const D6I_NINGXI_ENTER_POLL_MS = 80;
// 选怪/选精英后原地快轮询「挑战」（含锁定阵容检查），避开主循环空等（原均耗 ~1.17s）。
const D6I_SELECT_CHALLENGE_POLL_MS = 100;
const D6I_SELECT_CHALLENGE_TIMEOUT_MS = 1400;
// 开局链连跳（确定试炼式神→上阵开启→法器→初始技能）原地短轮询，超时交主循环兜底。
const D6I_START_CHAIN_POLL_MS = 100;
const D6I_START_CHAIN_TIMEOUT_MS = 1400;
// 结算连跳（获得奖励→通关统计→入口开启）原地短轮询，避开主循环空等。
// v21 实测统计页退回入口中位 2367ms，原 1800ms 刚好提前超时退回主循环；放宽至 2800ms 让绝大多数原地秒点。
const D6I_SETTLE_POLL_MS = 100;
const D6I_SETTLE_STATS_TIMEOUT_MS = 1400;
const D6I_SETTLE_START_TIMEOUT_MS = 2800;
// 未知岛屿连续出现多久才提示并暂停点击（过滤转场残影）。
const D6I_UNKNOWN_NOTIFY_MS = 10000;
const D6I_UNKNOWN_CONT_GAP_MS = 4000;
// 首领挑战页点击超时。
const D6I_BOSS_TIMEOUT_MS = 60000;
// 选卡点击后的锁：覆盖界面关闭动画，避免同一屏重复点击。
// 1500ms 会让混沌精英第 2 轮选卡白等约 1s（实测 pick1→pick2 = 2.27s），这里降到 600ms，
// 并配合下面的选卡后快轮询：新面板一出现就点，点空了则由轮询按 400ms 间隔补点。
const D6I_CARD_CLICK_LOCK_MS = 600;
const D6I_NINGXI_CLICK_LOCK_MS = 1200;
// 结算/统计界面的「同屏连续点击」判定窗口：
// settleClickCount 只在窗口内连续点击才会累加，超过 5s 视为换了一个界面重新计数。
const D6I_SETTLE_CLICK_RESET_MS = 5000;
// 选卡后原地快轮询：混沌精英有 2 轮选卡，主循环每圈约 600ms，原地 120ms 轮询可提前 ~0.6~1.2s。
// 轮询同时负责点掉战斗后的宁息回血面板（原来要等主循环下一圈，约多等 0.3~0.5s）。
const D6I_CARD_POLL_MS = 100;
const D6I_CARD_POLL_TIMEOUT_MS = 1800;
const D6I_CARD_POLL_MIN_GAP_MS = 400;
// 右下角「离开」与主地图「唤息」位置重合：点完离开后的过渡帧里如果重复命中，
// 第二次点击会落到地图的唤息上（扣 300 且换行）。冷却期内跳过淬炼/宝匣的离开判定。
const D6I_RIGHT_LEAVE_COOLDOWN_MS = 1500;

// v6/v8 实测含回图：神秘约 3s，宁息商店约 4s，淬炼约 4.2s，鏖战约 11.4s。
// v6 混沌 13 次宝匣、7 次精英，按各自均值 3.31s / 13.55s 估算约 6.9s。
// 地图上的混沌图标不区分宝匣和精英，竖排标签和小地图兜底共用这份顺序。
const D6I_MAP_ORDER = ['神秘', '宁息', '淬炼', '混沌', '鏖战'];
const D6I_MAP_PRIORITY = D6I_MAP_ORDER.reduce((priority, type, index) => {
	priority[type] = D6I_MAP_ORDER.length - index;
	return priority;
}, {} as { [key: string]: number });

// Func324.operator 状态索引，与数组顺序严格一一对应
const D6I_ID = 324;
const OP = {
	START: 0,
	CONFIRM_SHIKIGAMI: 1,
	START_DEPLOY: 2,
	WEAPON_PICK: 3,
	INIT_SKILL: 4,
	HUANXI_DARK: 5,
	HUANXI_BRIGHT: 6,
	MAP_SLOTS: 7,
	NINGXI_SKIP: 8,
	MYSTERY_EXIT: 9,
	QUENLIAN_EXIT: 10,
	CHAOS_ELITE: 11,
	BATTLE_SELECT_MONSTER: 12,
	BATTLE_CHALLENGE: 13,
	CARD_FIXED_PICK: 14,
	BOSS_CHALLENGE: 15,
	BATTLE_FAIL_GIVEUP: 16,
	BATTLE_FAIL_CONFIRM: 17,
	SETTLE_DONE: 18,
	CHAOS_CHEST: 19,
	NINGXI_SHOP: 20,
	STATS_CONTINUE: 21,
	MAP_TITLE: 22,
	QUENLIAN_FIGHT_CANCEL: 23,
	BATTLE_LINEUP_UNLOCKED: 24,
	BATTLE_LINEUP_LOCKED: 25,
	HUANXI_AVAILABLE: 26,
	HUANXI_CONFIRM: 27,
	HUANXI_GENERIC_DIALOG: 28,
	SETTLE_DONE_TALL: 29,
	REWARD_SKIP: 30,
	NINGXI_ENTER_CONFIRM: 31,
	BLESSING_USE: 32,
} as const;
// 地图阶段的 operator：命中它们不算“离开地图”，标签连点计数不清零。
const D6I_MAP_PHASE_OPERATORS: { [key: number]: boolean } = {
	[OP.HUANXI_DARK]: true,
	[OP.HUANXI_BRIGHT]: true,
	[OP.MAP_TITLE]: true,
	[OP.HUANXI_CONFIRM]: true,
};

// 开局阶段的 operator：命中它们不能算“本局已有进展”，用于防止过渡帧重复命中「开启」时重复统计。
const D6I_STARTUP_OPERATORS: { [key: number]: boolean } = {
	[OP.START]: true,
	[OP.CONFIRM_SHIKIGAMI]: true,
	[OP.START_DEPLOY]: true,
	[OP.WEAPON_PICK]: true,
	[OP.INIT_SKILL]: true,
};

// ===================== 二、运行期状态 =====================
let mapWarmedUp = false;
let lastScriptRunDate = 0;
let mapPollTime = 0;
let lastMapClickTime = 0;
let mapClickSig = '';
let mapClickAttempt = 0;
let labelClickStreak = 0;
let lastActiveTime = 0;
let settleClickCount = 0;
let lastSettleClickTime = 0;
let mapStateCache: { hash: string; withLookahead: boolean; allowHuanxi: boolean; state: D6CIMapState } | null = null;

let lastMapReturnTime = 0;
let lastMapReturnSource = '';
let verifyMapLabelUntil = 0;
let huanxiUsedOnRow = false;
let preferSummonedNingxi = false;
let huanxiPending: {
	startedAt: number;
	deadlineAt: number;
	lastExternalFuncAt: number;
	before: string;
	confirmed: boolean;
	confirmAttempts: number;
	confirmClickAt: number;
	ocrAttempts: number;
	ocrAt: number;
	candidate: string;
	candidateAt: number;
	labelX: number;
	labelY: number;
	labelAt: number;
} | null = null;

function d6iMarkMapReturn(source: string, time: number): void {
	lastMapReturnTime = time;
	lastMapReturnSource = source;
}

function d6iConfirmMapReturn(): void {
	huanxiUsedOnRow = false;
	preferSummonedNingxi = false;
	mapStateCache = null;
	lastMapClickTime = 0;
}
let lastCardClickTime = 0;
let lastNingxiClickTime = 0;
let lastRightLeaveClickTime = 0;
let lastLineupLockTime = 0;
let lineupLockRetry = 0;

let started = false;
let runProgress = false;
let times = 0;
let beginTime = 0;
let runStatsAnnounced = false;
let currentBegin = 0;
let bossStartTime = 0;
let battleFailHandled = false;

let unknownNotified = false;
let unknownFirstTime = 0;
let unknownLastTime = 0;

const d6iLoggedFlags: { [key: string]: boolean } = {};
function d6iLogOnce(key: string, msg: string): void {
	if (d6iLoggedFlags[key]) return;
	d6iLoggedFlags[key] = true;
	console.log(`[d6ci] ${msg}`);
}

/**
 * 重置本功能的运行期状态。
 * 停止后在同一脚本引擎里重新启动 / 切换方案时，模块级变量不会自动清空，
 * 上一会话残留的 started / lastActiveTime / bossStartTime / times 会让新会话
 * 第一帧就命中「卡死/首领超时」看门狗并直接结束脚本（表现为一启动就结束），
 * 或让 times 带着上一会话的进度提前触发 overTimes 切换。会话切换时必须整体重置。
 */
function d6ciResetSessionState(): void {
	mapPollTime = 0;
	lastMapClickTime = 0;
	mapClickSig = '';
	mapClickAttempt = 0;
	labelClickStreak = 0;
	lastActiveTime = 0;
	settleClickCount = 0;
	lastSettleClickTime = 0;
	mapStateCache = null;
	lastMapReturnTime = 0;
	lastMapReturnSource = '';
	verifyMapLabelUntil = 0;
	huanxiUsedOnRow = false;
	preferSummonedNingxi = false;
	huanxiPending = null;
	lastCardClickTime = 0;
	lastNingxiClickTime = 0;
	lastRightLeaveClickTime = 0;
	lastLineupLockTime = 0;
	lineupLockRetry = 0;
	started = false;
	runProgress = false;
	times = 0;
	beginTime = 0;
	runStatsAnnounced = false;
	currentBegin = 0;
	bossStartTime = 0;
	battleFailHandled = false;
	unknownNotified = false;
	unknownFirstTime = 0;
	unknownLastTime = 0;
}

/**
 * 小地图帧哈希：直接从 Bitmap 抽样 cols×rows 个像素做 16 级量化 FNV 哈希（约 1~2ms），
 * 用于跳过像素未变化的重复识别；与取点无关。
 */
function d6iBitmapHash(bitmap: any, cols: number, rows: number): string {
	const width = bitmap.getWidth();
	const height = bitmap.getHeight();
	if (width <= 0 || height <= 0) return '';
	const stepX = Math.max(1, Math.floor(width / cols));
	const stepY = Math.max(1, Math.floor(height / rows));
	let h = 2166136261;
	for (let y = 0; y < height; y += stepY) {
		for (let x = 0; x < width; x += stepX) {
			const color = bitmap.getPixel(x, y);
			h = (((h ^ (((color >> 16) & 0xff) >> 4)) * 16777619) >>> 0);
			h = (((h ^ (((color >> 8) & 0xff) >> 4)) * 16777619) >>> 0);
			h = (((h ^ ((color & 0xff) >> 4)) * 16777619) >>> 0);
		}
	}
	return String(h);
}

export class Func324 implements IFuncOrigin {
	id = 324;
	name = '六道茨木';
	desc = '六道之门·茨木速刷（净佛刹）；不识别/不选buff；应排在[2退出结算]前';
	config = [{
		desc: '配置',
		config: [{
			name: 'pushResult',
			desc: '结束时使用ospPush推送结果',
			type: 'switch',
			default: false,
		}, {
			name: 'overTimes',
			desc: '挂机局数，完成后自动切换方案，0表示一直刷',
			type: 'integer',
			default: '0'
		}, {
			name: 'next_scheme',
			desc: '下一个方案',
			type: 'scheme',
			default: '返回庭院',
		}],
	}];

	// ===================== 三、operator 识别配置 =====================
	operator: IFuncOperatorOrigin[] = [
		{ // 0 START: 六道之门入口「开启」（只进入试炼选择）
			desc: [1280, 720, [
				[right, 1176, 659, 0x19282c],
				[right, 1148, 611, 0x2e3c37],
				[right, 1185, 614, 0xcac497],
				[right, 1196, 638, 0x415047],
				[right, 1206, 666, 0x97a796],
				[right, 1210, 588, 0x72623a],
			]],
			oper: [[right, 1280, 720, 1122, 578, 1235, 668, 600]],
		},
		{ // 1 CONFIRM_SHIKIGAMI: 试炼式神列表右下「确定」
			// 试炼式神默认已选中，不需要点式神卡；直接点「确定」。
			// 1280x720 实机取点：MuMu-20261126-214320-494.png
			desc: [1280, 720, [
				[right, 1165, 608, 0x081c24],
				[right, 1225, 661, 0xd1d2c0],
				[right, 1135, 625, 0xcdd0bd],
				[right, 1182, 634, 0xa2bda3],
				[right, 1210, 636, 0xffe8a3],
				[right, 1147, 588, 0x989465],
			]],
			oper: [[right, 1280, 720, 1128, 590, 1240, 665, 200]],
		},
		{ // 2 START_DEPLOY: 上阵页右下「开启 x60」（真正开始本局）
			// 1280x720 实机取点：MuMu-20261126-214323-074.png
			desc: [1280, 720, [
				[right, 1174, 636, 0xb0b8b0],
				[right, 1145, 618, 0xaaaaaa],
				[right, 1200, 635, 0x5c6655],
				[right, 1189, 611, 0xaea982],
				[right, 1209, 663, 0xbccdb3],
				[right, 1180, 663, 0x898989],
			]],
			oper: [[right, 1280, 720, 1125, 575, 1245, 665, 350]],
		},
		{ // 3 WEAPON_PICK: 法器三选一 → 最左「金刚杵」的「选择」
			// 依据：视频与实机截图都出现「获得法器 金刚杵」提示（如 214327-504 顶部提示）。
			// 1280x720 实机取点：MuMu-20261126-214325-026.png
			// 若要改选破邪弓/伏魔剑：desc 点与 oper 点击区都要移到对应卡片的「选择」按钮，不能只改点击区。
			desc: [1280, 720, [
				[left, 280, 624, 0x514b3e],
				[left, 251, 624, 0x4f4731],
				[left, 208, 618, 0xb5a375],
				[left, 308, 599, 0x82765c],
				[left, 310, 639, 0x262221],
			]],
			oper: [[left, 1280, 720, 205, 600, 310, 645, 200]],
		},
		{ // 4 INIT_SKILL: 初始技能三选一 → 最右「大妖威势」的「选择」
			// 依据：实机主地图出现「获得新技能 大妖威势 / 技能 大妖威势 已装配」（如 214331-137）。
			// 1280x720 实机取点：MuMu-20261126-214327-504.png
			// 若要改选炼狱豪拳/诅咒鬼手：desc 点与 oper 点击区都要移到对应卡片的「选择」按钮。
			desc: [1280, 720, [
				[center, 973, 575, 0xd6d2c2],
				[center, 947, 567, 0xf7f2df],
				[center, 935, 594, 0xd4cdad],
				[center, 1018, 592, 0xbcbc9e],
				[center, 991, 594, 0xfdf5db],
			]],
			oper: [[center, 1280, 720, 922, 556, 1035, 608, 300]],
		},
		{ // 5 HUANXI_DARK: 右下「唤息」灰态，用于排除不可用状态。
			desc: [1280, 720, [
				[right, 1188, 619, 0x484848],
				[right, 1156, 601, 0x555555],
				[right, 1134, 606, 0x5d5d5d],
				[right, 1149, 591, 0x484848],
			]],
			notForCnt: true,
		},
		{ // 6 HUANXI_BRIGHT: 唤息文字/外圈，亮暗态都命中，仅用于判断主地图。
			desc: [1280, 720, [
				[right, 1162, 665, 0xcdc9b8],
				[right, 1142, 674, 0x676355],
				[right, 1188, 665, 0xa7a396],
				[right, 1143, 693, 0xb9b5a3],
				[right, 1171, 689, 0xcfcbb8],
				[right, 1180, 649, 0x312e29],
			]],
			notForCnt: true,
		},
		{ // 7 MAP_SLOTS: 主地图固定选择位（顺序与 d6ciMap 的 D6CI_MAP_SLOTS 一致）
			oper: [
				[center, 1280, 720, 625, 370, 685, 500, 500], // single（实测淬炼单节点竖排名约 x645~660 / y340~460）
				[center, 1280, 720, 384, 380, 424, 550, 500], // two-left
				[center, 1280, 720, 885, 410, 940, 570, 500], // two-right
				[center, 1280, 720, 265, 370, 320, 520, 500], // three-left
				[center, 1280, 720, 710, 400, 765, 560, 500], // three-center
				[center, 1280, 720, 1005, 380, 1065, 540, 500], // three-right
				[center, 1280, 720, 190, 390, 240, 540, 500], // four-1
				[center, 1280, 720, 450, 510, 505, 660, 500], // four-2
				[center, 1280, 720, 870, 520, 925, 670, 500], // four-3
				[center, 1280, 720, 1000, 420, 1060, 570, 500], // four-4
			],
		},
		{ // 8 NINGXI_SKIP: 宁息之屿-点空白关闭（放弃奖励，恢复式神生命值）
			// 跨帧取点：214528-328 + 214128-334（面板标题/提示条）
			desc: [1280, 720, [
				[center, 513, 249, 0xdededd],
				[center, 756, 231, 0x3b3733],
				[center, 549, 238, 0xc6c4c2],
				[center, 649, 248, 0x4a433d],
				[center, 800, 248, 0xb4b4b2],
				[center, 487, 248, 0xdbdad9],
			]],
			// 点面板右侧空白处关闭（不要点中间的奖励物品）
			oper: [[center, 1280, 720, 1000, 350, 1150, 480, 500]],
		},
		{ // 9 MYSTERY_EXIT: 神秘之屿-返回（不仿造/不转换）
			// 跨帧取点：214647-008 + 213834-512（左上「神秘之屿」标题）
			desc: [1280, 720, [
				[left, 161, 40, 0xd5dcdb],
				[left, 143, 59, 0xe2eae8],
				[left, 108, 59, 0xe5edec],
				[left, 189, 39, 0xcdd4d1],
				[left, 226, 61, 0xcfd7d4],
			]],
			// 左上返回箭头；不点右侧「仿造/转换」
			oper: [[left, 1280, 720, 10, 20, 55, 70, 400]],
		},
		{ // 10 QUENLIAN_EXIT: 淬炼之屿-离开（不赌）
			// 跨帧取点：左上「淬炼之屿」标题 + 右下「离开」白色门箭头图标（8 张已稳定淬炼帧验证）。
			// 必须同时匹配右下「离开」并加 retest：入场时左上标题先出、右侧面板从右向左滑入，
			// 只判标题会在滑入途中点到经过右下角的「以"德"服人」，触发淬炼战斗并被 002 误点确定。
			desc: [1280, 720, [
				[left, 135, 57, 0xdce3e1],
				[left, 162, 45, 0xb4b9b6],
				[left, 108, 34, 0xecf5f4],
				[left, 233, 49, 0xdce4e2],
				[left, 187, 58, 0xcad1ce],
				[right, 1198, 646, 0xf4e9d3],
				[right, 1211, 643, 0xf7efdc],
				[right, 1231, 655, 0xf3e2c8],
				[right, 1243, 652, 0x17130e],
				[right, 1242, 670, 0x251f16],
			]],
			// 严格收紧到「离开」门箭头中心，远离左侧「阵容」与「以"德"服人」
			oper: [[right, 1280, 720, 1196, 638, 1238, 680, 500]],
			retest: 250,
		},
		{ // 11 CHAOS_ELITE: 混沌之屿-精英选择
			// 跨帧取点：214454-162 + 214453-123（左上「混沌之屿」标题 +「精英·XX」竖排字）
			// 额外带精英竖排字的点：宝匣界面的「幸运宝匣」在这几个位置颜色完全不同，
			// 避免宝匣界面被当成精英、把宝匣本体点开。
			desc: [1280, 720, [
				[left, 126, 49, 0xcad0cd],
				[left, 197, 57, 0xd0d7d6],
				[left, 164, 59, 0xdde5e3],
				[left, 233, 49, 0xdce4e2],
				[left, 178, 39, 0x808481],
				[center, 633, 192, 0xffffff],
				[center, 651, 231, 0xffe3c7],
				[center, 650, 204, 0x725736],
				[center, 607, 336, 0x85794a],
			]],
			// 点精英立绘（如「精英·两面佛」），选中后由 pollBattleChallenge 快轮询点挑战
			oper: [[center, 1280, 720, 700, 270, 800, 400, 150]],
		},
		{ // 12 BATTLE_SELECT_MONSTER: 鏖战之屿-点右侧怪物
			// 跨帧取点：214521-082 + 214553-043（左上「鏖战之屿」标题）
			desc: [1280, 720, [
				[left, 153, 58, 0xdfe7e5],
				[left, 197, 57, 0xd2d9d7],
				[left, 177, 39, 0xcad1ce],
				[left, 232, 55, 0xb0b5b1],
				[left, 106, 49, 0xd2d8d5],
			]],
			// 点右侧怪物（如「普通·烟烟罗」）；选中后由 pollBattleChallenge 快轮询点挑战
			oper: [[center, 1280, 720, 740, 220, 900, 420, 150]],
		},
		{ // 13 BATTLE_CHALLENGE: 挑战
			// 跨帧取点：214521-082 + 215331-849（右下「挑战」按钮）
			desc: [1280, 720, [
				[right, 1206, 658, 0xc0c5af],
				[right, 1146, 613, 0x1b2b30],
				[right, 1171, 595, 0x223232],
				[right, 1198, 632, 0xf1df9a],
				[right, 1173, 621, 0x435250],
			]],
			oper: [[right, 1280, 720, 1100, 590, 1250, 690, 800]],
		},
		{ // 14 CARD_FIXED_PICK: 选卡界面-固定点第 4 张「万相之赐」的「选择」
			// 跨帧取点：214526-816 + 214151-223（最右卡片/选择区）
			desc: [1280, 720, [
				[right, 1099, 574, 0x4d4c4a],
				[right, 1066, 568, 0xb9b5a9],
				[right, 1149, 592, 0xcbcbaa],
				[right, 1031, 554, 0x9a9383],
				[right, 981, 521, 0x65645c],
				[right, 981, 558, 0x676762],
			]],
			// 第 4 张「万相之赐」的「选择」；不点刷新（右下 50/60 剩N次）
			oper: [[right, 1280, 720, 980, 545, 1140, 620, 300]],
		},
		{ // 15 BOSS_CHALLENGE: 首领挑战（圣觉法师 / 破魔伏诛界面）
			// 跨帧取点：214708-959 + 214246-510（左上「破魔伏诛」标题）
			desc: [1280, 720, [
				[left, 207, 58, 0xe1e9e7],
				[left, 152, 39, 0x4d4a44],
				[left, 190, 39, 0x52514b],
				[left, 135, 57, 0xd6dddb],
				[left, 226, 37, 0xb8bdb9],
			]],
			// 右下「挑战」
			oper: [[right, 1280, 720, 1120, 600, 1250, 700, 1500]],
		},
		{ // 16 BATTLE_FAIL_GIVEUP: 战斗失败-放弃前行（暂不处理）
		},
		{ // 17 BATTLE_FAIL_CONFIRM: 战斗失败-确定放弃（暂不处理）
		},
		{ // 18 SETTLE_DONE: 结算-点空白关闭
			// 跨帧取点：214732-821 + 214733-329 的**面板标题/卷轴边缘**（不要取物品图标，每次奖励不同）。
			desc: [1280, 720, [
				[center, 622, 188, 0xc6aa67],
				[center, 737, 188, 0x8c6b3f],
				[center, 540, 182, 0xc8ac68],
				[center, 594, 180, 0xe2c97a],
				[center, 671, 180, 0xc7ab67],
				[center, 711, 183, 0xdec477],
				[center, 653, 182, 0xc9ae69],
			]],
			// 点面板外/空白处关闭（与宁息面板一致）
			oper: [[center, 1280, 720, 1000, 560, 1160, 660, 300]],
		},
		{ // 19 CHAOS_CHEST: 混沌之屿-幸运宝匣（直接离开）
			// 只用静态 2D HUD 取点：左上「混沌之屿」标题 + 右下「离开」按钮。
			// 不再取宝匣模型/「幸运宝匣」3D 竖排字——宝匣开合状态、镜头角度、金字光效都会让
			// 3D 取点漂移（实测开箱帧有 1 点 L1=89），曾导致宝匣界面完全不识别、脚本卡死。
			// 与混沌精英区分：精英页右下是「挑战」，宝匣页是「离开」，两者不会互相命中。
			desc: [1280, 720, [
				[left, 126, 49, 0xcad0cd],
				[left, 197, 57, 0xd0d7d6],
				[left, 164, 59, 0xdde5e3],
				[left, 233, 49, 0xdce4e2],
				[left, 183, 40, 0x4e4e48],
				[right, 1194, 641, 0xf8edd7],
				[right, 1182, 640, 0xf7efdc],
				[right, 1168, 643, 0xf4e9d3],
				[right, 1212, 650, 0x17130e],
				[right, 1210, 669, 0x251f16],
			]],
			// 宝匣的「离开」比淬炼/商店偏左约 30px，收紧到门箭头中心
			oper: [[right, 1280, 720, 1165, 635, 1212, 700, 500]],
			retest: 200,
		},
		{ // 20 NINGXI_SHOP: 宁息之屿-商店（直接离开，不买不刷新）
			// 跨帧取点：adb_shop_20261127 + 215404-186（左上「宁息之屿」标题 + 右下「离开」图标）
			// 与宁息回血面板区分：回血面板标题是「获得奖励」，没有左上「宁息之屿」和右下「离开」。
			desc: [1280, 720, [
				[left, 161, 59, 0xdee6e4],
				[left, 189, 39, 0xcdd4d1],
				[left, 137, 59, 0xdbe3e0],
				[left, 226, 61, 0xd0d7d4],
				[left, 112, 32, 0x443e34],
				[right, 1206, 621, 0xf4e9d3],
				[right, 1232, 620, 0xf8edd8],
				[right, 1239, 631, 0xf3e2c8],
				[right, 1251, 688, 0x2d2a1f],
				[right, 1251, 676, 0x2c281f],
			]],
			// 收紧到商店右下「离开」门箭头中心（略高于淬炼约 22px）
			oper: [[right, 1280, 720, 1202, 620, 1244, 662, 500]],
			retest: 200,
		},
		{ // 21 STATS_CONTINUE: 通关统计界面-点击空白处继续
			// 跨帧取点：adb_stats_20261127 + 214735-373 + 214736-404（右下「分享」印章 + 左侧「击败普通妖怪」静态白字）
			// 避免只取底部深棕色背景导致在战斗入场地面误触发提前结算统计。
			desc: [1280, 720, [
				[right, 1225, 679, 0xfafaea],
				[right, 1209, 654, 0xe4dfd1],
				[right, 1180, 659, 0xe9e0d2],
				[right, 1237, 694, 0x2b2517],
				[right, 1237, 638, 0x262013],
				[left, 130, 388, 0xcfd0d3],
				[left, 205, 385, 0xcecfd2],
			]],
			// 点统计界面空白处（避开右下「分享」）
			oper: [[center, 1280, 720, 850, 550, 1000, 650, 300]],
		},
		{ // 22 MAP_TITLE: 主地图左上「净佛刹」标题（仅识别，用于判断当前在主地图）
			// 唤息按钮在万相铃不足时会变暗，用亮态 desc 会漏判；标题是静态的，始终能识别。
			// 跨帧取点：adb_s2 + adb_map + 214331。
			desc: [1280, 720, [
				[left, 180, 58, 0xecf5f4],
				[left, 110, 49, 0xe2eae8],
				[left, 198, 41, 0xeef7f6],
				[left, 147, 49, 0xe2eae8],
				[left, 54, 65, 0xd8cebc],
				[left, 55, 31, 0xefede3],
			]],
			notForCnt: true,
		},
		{ // 23 QUENLIAN_FIGHT_CANCEL: 淬炼之屿「以"德"服人」确认弹窗-点取消（兜底防线）
			// 若任何原因弹出「是否击败魔罗心魄无消耗进行淬炼？」，先于 002_退出结算 拦截并点「取消」，
			// 防止 002 把它当成通用确认框点「确定」进入战斗。与「是否离开淬炼之屿」弹窗区分（L1=448）。
			desc: [1280, 720, [
				[center, 793, 295, 0x3a2a19],
				[center, 431, 317, 0xc4b29d],
				[center, 591, 286, 0x513e27],
				[center, 432, 289, 0xa59282],
				[center, 521, 303, 0xb8a993],
				[center, 499, 427, 0xb86a60],
				[center, 524, 446, 0x750a00],
				[center, 549, 447, 0x9b543c],
			]],
			oper: [[center, 1280, 720, 460, 418, 595, 458, 500]],
			notForCnt: true,
		},
		{ // 24 BATTLE_LINEUP_UNLOCKED: 鏖战/混沌挑战页-阵容未锁定（点此处勾选锁定阵容）
			// 跨帧取点：未锁深棕菱形框 3 点 + 金色开锁体 2 点 + 右侧「阵」白字 2 点；
			// 与已锁态 L1 差 575~582，全量 451 张非未锁截图 0 误判。
			desc: [1280, 720, [
				[right, 972, 656, 0x2c1200],
				[right, 987, 672, 0x2c1600],
				[right, 958, 671, 0x241705],
				[right, 972, 658, 0xe4ca9a],
				[right, 973, 666, 0xc9b38d],
				[right, 1013, 670, 0xf8f5e5],
				[right, 1006, 663, 0xf1e6d1],
			]],
			oper: [[right, 1280, 720, 956, 650, 1020, 686, 500]],
			notForCnt: true,
		},
		{ // 25 BATTLE_LINEUP_LOCKED: 鏖战/混沌挑战页-阵容已锁定（仅识别，防误点解锁）
			// 跨帧取点：已锁亮紫白菱形边 + 亮金锁扣 + 右侧「阵」白字（与未锁态 L1 差 573~583）。
			desc: [1280, 720, [
				[right, 972, 656, 0xfae2a4],
				[right, 987, 669, 0xbdb2f2],
				[right, 960, 666, 0xb9aee6],
				[right, 973, 678, 0x160e06],
				[right, 1013, 670, 0xf8f5e5],
				[right, 1006, 663, 0xf1e6d1],
			]],
			notForCnt: true,
		},
		{ // 26 HUANXI_AVAILABLE: 「唤息」金色底纹，净佛刹实机取点。
			desc: [1280, 720, [
				[right, 1188, 619, 0x58452e],
				[right, 1156, 601, 0x69522e],
				[right, 1134, 606, 0x735b31],
				[right, 1149, 591, 0x59452d],
			]],
			oper: [[right, 1280, 720, 1125, 585, 1190, 643, 150]],
			notForCnt: true,
		},
		{ // 27 HUANXI_CONFIRM: 唤息专属确认弹窗的正文与确认按钮。
			desc: [1280, 720, [
				[center, 799, 268, 0xd9c5ae],
				[center, 467, 429, 0xda624a],
				[center, 700, 431, 0xe9b05e],
				[center, 641, 429, 0xd9c5ae],
				[center, 715, 319, 0x2e2a26],
				[center, 774, 325, 0x272420],
				[center, 800, 324, 0x272420],
				[center, 798, 310, 0x38342e],
			]],
			oper: [[center, 1280, 720, 704, 422, 806, 454, 150]],
			notForCnt: true,
		},
		{ // 28 HUANXI_GENERIC_DIALOG: 仅用于 OCR 兜底检测。
			desc: '退出结算_取消确认框',
			notForCnt: true,
		},
		{ // 29 SETTLE_DONE_TALL: 结算-3排「获得奖励」弹窗（点空白关闭，抢在 002_退出结算 1s 等待前接管）
			// 跨 6 帧 3 排奖励截图零差异取点（213915 / 214310 / 215430），全量 453 张其它图 0 误判。
			desc: [1280, 720, [
				[center, 387, 328, 0xd9c5ae],
				[center, 504, 293, 0xe6ceae],
				[center, 687, 292, 0xddc5bd],
				[center, 893, 303, 0xd9c5ae],
				[center, 481, 167, 0x412e24],
				[center, 841, 166, 0x432f25],
				[center, 555, 155, 0xf1d984],
			]],
			oper: [[center, 1280, 720, 1000, 560, 1160, 660, 300]],
		},
		{ // 30 REWARD_SKIP: 战后通用「获得奖励」弹窗（顶部金色大字+深棕描边，兼容无「放弃奖励，恢复式神生命值」副标题的 150/100 万相铃奖励）
			// 跨 3 帧（stuck_reward_v19 + 214528-328 + 214128-334）稳定取点，全量 459 张本地截图 32/32 精准命中、0 误报。
			desc: [1280, 720, [
				[center, 573, 134, 0xfee78a],
				[center, 621, 136, 0xfee393],
				[center, 667, 137, 0xfbe393],
				[center, 729, 139, 0xf9e290],
				[center, 561, 138, 0x544025],
				[center, 744, 160, 0x5b4328],
				[center, 696, 141, 0x5a4225],
			]],
			// 点右侧空白处关闭（避开中间奖励图标）
			oper: [[center, 1280, 720, 1000, 350, 1150, 480, 400]],
		},
		{ // 31 NINGXI_ENTER_CONFIRM: 万相铃不足进入宁息之屿确认弹窗-点「进入」
			// 弹窗米黄底 + 红取消/黄进入按钮 +「大人的万相铃不足，是否仍要进入宁息之屿？」正文黑字与「进入」按钮字；
			// 抢在 002_退出结算 500ms 等待前秒点。
			desc: [1280, 720, [
				[center, 460, 268, 0xd4bfa5],
				[center, 799, 268, 0xd9c5ae],
				[center, 467, 429, 0xda624a],
				[center, 690, 431, 0xe9b05e],
				[center, 641, 429, 0xd9c5ae],
				[center, 526, 300, 0x272420],
				[center, 823, 305, 0x272420],
				[center, 470, 338, 0x272420],
				[center, 737, 427, 0x272420],
			]],
			oper: [[center, 1280, 720, 695, 420, 815, 456, 150]],
			notForCnt: true,
		},
		{ // 32 BLESSING_USE: 战后「使用万相赐福获得双倍掉落」
			...createD6BlessingOperator('center'),
		},
	];

	// ===================== 四、主流程 =====================
	operatorFunc(thisScript: Script, thisOperator: IFuncOperator[]): boolean {
		// Rhino 首次调用地图识别才编译热点循环，这里预热并顺带跑一次 bitmap 解包。
		if (!mapWarmedUp) {
			mapWarmedUp = true;
			warmUpD6CIMap();
			let warmBmp: any = null;
			try {
				warmBmp = android.graphics.Bitmap.createBitmap(32, 32, android.graphics.Bitmap.Config.ARGB_8888);
				bitmapToImageData(warmBmp);
			} catch (e) {
				// 预热失败忽略
			} finally {
				try {
					if (warmBmp) warmBmp.recycle();
				} catch (e) {
					// 忽略回收异常
				}
			}
		}

		const thisConf = thisScript.scheme.config['324'] || {};
		const now = () => new Date().getTime();
		const log = (msg: string) => console.log(`[d6ci] ${msg}`);

		// 会话切换（停止后重新启动 / 方案来回切换）先整体重置运行期状态：
		// Script._run 每次都会刷新 runDate，同一引擎内模块级变量不会自动清空。
		const sessionStamp = thisScript.runDate ? thisScript.runDate.getTime() : 0;
		if (sessionStamp && sessionStamp !== lastScriptRunDate) {
			const prevTimes = times;
			lastScriptRunDate = sessionStamp;
			d6ciResetSessionState();
			if (prevTimes > 0) {
				log(`会话切换，已重置状态（上一会话 ${prevTimes} 局）`);
			}
		}

		// ---- 基础工具 ----
		const isReady = (item?: IFuncOperator): item is IFuncOperator => !!(item && item.desc && item.desc.length);

		const oper = (indexes: number[], name: string, retest = 0): boolean => {
			const operator = indexes.map(index => thisOperator[index]).filter(isReady);
			if (operator.length === 0) return false;
			const matched = !!thisScript.oper({ id: D6I_ID, name, operator }, retest);
			if (matched) {
				lastActiveTime = now();
				// 命中非开局 operator 说明本局已经推进过（有岛屿/地图/结算证据）。
				for (let i = 0; i < indexes.length; i++) {
					if (!D6I_STARTUP_OPERATORS[indexes[i]]) {
						runProgress = true;
						break;
					}
				}
				// 命中非地图阶段界面（岛屿/战斗/选卡/统计等）说明地图标签点击已生效，清零连点计数。
				for (let i = 0; i < indexes.length; i++) {
					if (!D6I_MAP_PHASE_OPERATORS[indexes[i]]) {
						labelClickStreak = 0;
						verifyMapLabelUntil = 0;
						break;
					}
				}
			}
			return matched;
		};

		// 只做识别，不点击。
		const detect = (index: number, name: string, similar?: number): boolean => {
			const item = thisOperator[index];
			if (!isReady(item)) return false;
			return thisScript.desc({
				id: D6I_ID,
				name,
				operator: [item],
			}, similar === undefined ? thisScript.scheme.commonConfig : { ...thisScript.scheme.commonConfig, colorSimilar: similar });
		};

		// ---- 死锁看门狗：本局内连续 120s 没有任何进展 → 停止并提示 ----
		// 只在 started（本局进行中）时生效；停在入口等待「开启」不算死锁。
		// 战斗/结算期间本功能通常不会被调用（由方案里的战斗/结算功能处理），
		// 所以「进展」要同时看本功能的 lastActiveTime 和脚本级 lastFuncDateTime/currentDate，
		// 否则战斗结束回到本功能的第一帧会拿几分钟前的 lastActiveTime 误判卡死并直接结束脚本。
		const lastFuncStamp = thisScript.lastFuncDateTime ? thisScript.lastFuncDateTime.getTime() : 0;
		const loopStamp = thisScript.currentDate ? thisScript.currentDate.getTime() : 0;
		const lastProgressTime = Math.max(lastActiveTime || 0, lastFuncStamp, loopStamp);
		if (started && lastProgressTime > 0 && now() - lastProgressTime > D6I_STUCK_TIMEOUT_MS) {
			const msg = `本局超过${Math.round(D6I_STUCK_TIMEOUT_MS / 1000)}秒没有识别到任何进展，停止脚本`;
			log(msg);
			lastActiveTime = 0;
			thisScript.myToast(msg);
			thisScript.rerun('__停止脚本__');
			return true;
		}

		// ---- 小地图读取（识别实现在 d6ciMap.ts；像素未变化的帧命中哈希缓存，不缓存 null）----
		const readMapState = (withLookahead = true, allowHuanxi = true): D6CIMapState | null => {
			try {
				const helper = thisScript.helperBridge.helper;
				const region = D6CI_MINIMAP_DEV_REGION;
				const sr = helper.GetPoint(region.x0, region.y0, right);
				const er = helper.GetPoint(region.x1, region.y1, right);
				if (sr.x >= er.x || sr.y >= er.y) {
					d6iLogOnce('mapRegion', '小地图区域无效');
					return null;
				}
				const bitmap = helper.GetBitmap(sr.x, sr.y, er.x, er.y);
				if (!bitmap) {
					d6iLogOnce('mapBitmap', '小地图截图失败');
					return null;
				}
				try {
					const hash = d6iBitmapHash(bitmap, 12, 12);
					const cacheSatisfied = !!(hash && mapStateCache && mapStateCache.hash === hash
						&& (!withLookahead || (mapStateCache.withLookahead && (!allowHuanxi || mapStateCache.allowHuanxi))));
					if (cacheSatisfied && mapStateCache) {
						return mapStateCache.state;
					}
					const imgData = bitmapToImageData(bitmap);
					const state = analyzeD6CIMap(imgData, withLookahead, allowHuanxi);
					if (state) mapStateCache = { hash, withLookahead, allowHuanxi, state };
					return state;
				} finally {
					try {
						bitmap.recycle();
					} catch (e) {
						// 忽略回收异常
					}
				}
			} catch (e) {
				log(`小地图识别异常: ${e}`);
				return null;
			}
		};

		const detectMapSource = (): string => {
			// 入口也显示「净佛刹」，只有节点地图才有右下「唤息」。这组色点兼容亮暗态。
			if (!detect(OP.HUANXI_BRIGHT, '六道茨木_主地图唤息')) return '';
			return detect(OP.MAP_TITLE, '六道茨木_主地图标题') ? 'title+huanxi' : 'huanxi';
		};

		const mapRowSignature = (state: D6CIMapState): string => state.reachable.map(node => node.type).join('/');

		// 识别并确认唤息弹窗（彩色直配优先，通用弹窗走 OCR 兜底）。
		const tryConfirmHuanxiDialog = (pending: NonNullable<typeof huanxiPending>): { dialog: boolean; genericDialog: boolean; clicked: boolean } => {
			const time = now();
			const dialog = detect(OP.HUANXI_CONFIRM, '六道茨木_唤息正文', 96);
			const genericDialog = !dialog && detect(OP.HUANXI_GENERIC_DIALOG, '六道茨木_通用确认框');
			if (dialog && time < pending.deadlineAt
					&& !pending.confirmed
					&& pending.confirmAttempts < D6I_HUANXI_CONFIRM_ATTEMPTS
					&& (!pending.confirmClickAt || time - pending.confirmClickAt >= D6I_HUANXI_CONFIRM_RETRY_MS)) {
				const button = thisOperator[OP.HUANXI_CONFIRM].oper;
				if (button && button.length) {
					thisScript.regionClick(button);
					pending.confirmAttempts++;
					pending.confirmClickAt = now();
					lastActiveTime = pending.confirmClickAt;
					return { dialog, genericDialog, clicked: true };
				}
			}
			if (genericDialog && !pending.confirmed
					&& pending.confirmAttempts < D6I_HUANXI_CONFIRM_ATTEMPTS
					&& pending.ocrAttempts < D6I_HUANXI_OCR_ATTEMPTS
					&& (!pending.ocrAt || time - pending.ocrAt >= D6I_HUANXI_CONFIRM_RETRY_MS)) {
				pending.ocrAttempts++;
				pending.ocrAt = time;
				try {
					const helper = thisScript.helperBridge.helper;
					const start = helper.GetPoint(435, 286, center);
					const end = helper.GetPoint(848, 344, center);
					const text = thisScript.findText('宁息', 0, [start.x, start.y, end.x, end.y], '包含');
					if (text.some(item => /召[唤喚]\s*宁息|宁息之[屿嶼]/.test(item.label))) {
						const button = thisOperator[OP.HUANXI_CONFIRM].oper;
						if (button && button.length) {
							thisScript.regionClick(button);
							pending.confirmAttempts++;
							pending.confirmClickAt = now();
							lastActiveTime = pending.confirmClickAt;
							return { dialog, genericDialog, clicked: true };
						}
					}
				} catch (e) {
					log(`唤息确认文字识别失败: ${e}`);
				}
			}
			return { dialog, genericDialog, clicked: false };
		};

		const canTryHuanxi = (): boolean => started && !huanxiUsedOnRow && labelClickStreak === 0
				&& detect(OP.HUANXI_AVAILABLE, '六道茨木_唤息可用', 98)
				&& !detect(OP.HUANXI_DARK, '六道茨木_唤息不可用', 98);

		const tryHuanxi = (state: D6CIMapState): boolean => {
			const plan = planD6CIHuanxi(state);
			if (!plan) return false;
			const button = thisOperator[OP.HUANXI_AVAILABLE].oper;
			if (!button || !button.length) return false;
			huanxiUsedOnRow = true;
			const before = mapRowSignature(state);
			const startedAt = now();
			huanxiPending = {
				startedAt,
				deadlineAt: startedAt + D6I_HUANXI_TIMEOUT_MS,
				lastExternalFuncAt: thisScript.lastFuncDateTime ? thisScript.lastFuncDateTime.getTime() : 0,
				before,
				confirmed: false,
				confirmAttempts: 0,
				confirmClickAt: 0,
				ocrAttempts: 0,
				ocrAt: 0,
				candidate: '',
				candidateAt: 0,
				labelX: 0,
				labelY: 0,
				labelAt: 0,
			};
			thisScript.regionClick(button);
			lastActiveTime = now();
			// 弹窗通常在 200~350ms 内弹出，原地短轮询立刻确认，省掉一次主循环往返。
			for (let attempt = 0; attempt < D6I_HUANXI_CONFIRM_POLL_TRIES && huanxiPending; attempt++) {
				thisScript.keepScreen();
				const res = tryConfirmHuanxiDialog(huanxiPending);
				if (res.clicked) break;
				if (attempt < D6I_HUANXI_CONFIRM_POLL_TRIES - 1) sleep(D6I_HUANXI_CONFIRM_POLL_MS);
			}
			return true;
		};

		// 主地图标签统一点击出口（handleMapNodes 与唤息快确认共用）。
		const clickMapLabelPoint = (
			labelType: string,
			labelPoint: { x: number; y: number },
		): boolean => {
			verifyMapLabelUntil = 0;
			const { x, y } = labelPoint;
			runProgress = true;
			// 岛屿加载约 1.3s，缩短点击后等待可提前开始轮询；地图点击冷却仍防止连点。
			thisScript.regionClick([[x - 3, y - 3, x + 3, y + 3, 260]]);
			labelClickStreak++;
			lastActiveTime = now();
			lastMapClickTime = now();
			// 点了地图节点说明已经离开上一局的结算/统计界面，连点计数归零
			settleClickCount = 0;
			log(`点击节点名称 ${labelType}@${x},${y}`);
			// 点进宁息时若万相铃不足，弹窗约在 150~350ms 内出现：原地短轮询秒点「进入」，省去回主循环与 002 慢点。
			if (labelType === '宁息') {
				for (let attempt = 0; attempt < D6I_NINGXI_ENTER_POLL_TRIES; attempt++) {
					if (attempt > 0) sleep(D6I_NINGXI_ENTER_POLL_MS);
					thisScript.keepScreen();
					if (oper([OP.NINGXI_ENTER_CONFIRM], '六道茨木_宁息余额不足-进入')) {
						break;
					}
				}
			}
			return true;
		};

		// 扫描主地图 3D 竖排节点名称。
		const scanVisibleLabels = (scanOrder: string[]): {
			visibleTypes: string[];
			labelPoints: { [type: string]: { x: number; y: number } };
			labelType: string;
		} => {
			const visibleTypes: string[] = [];
			const labelPoints: { [type: string]: { x: number; y: number } } = {};
			let labelType = '';
			for (const type of scanOrder) {
				const key = `六道茨木_节点_${type}`;
				if (!thisScript.multiFindColors[key]) continue;
				const point = thisScript.findMultiColor(key, undefined, false, true);
				if (!point) continue;
				labelPoints[type] = point;
				if (!labelType) labelType = type;
				visibleTypes.push(type);
			}
			return { visibleTypes, labelPoints, labelType };
		};

		// ---- 主地图：识别到就点一个节点，靠点击冷却防连点（无步数确认）----
		const handleMapNodes = (mapSource: string, preReadState?: D6CIMapState | null): boolean => {
			const mapNow = now();
			const nextClickTime = lastMapClickTime + D6I_MAP_CLICK_COOLDOWN_MS;
			let frameMapState: D6CIMapState | null = preReadState || null;
			let preReadBeforeSettle = false;
			if (lastMapReturnTime > 0) {
				const returnTime = lastMapReturnTime;
				const returnSource = lastMapReturnSource;
				const returnMinMs = D6I_MAP_RETURN_MIN_MS_BY_SOURCE[returnSource] || D6I_MAP_RETURN_CLICK_MIN_MS;
				const readMinMs = D6I_MAP_RETURN_READ_MIN_MS_BY_SOURCE[returnSource] || Math.max(0, returnMinMs - 250);
				// 小地图早于 3D 镜头停稳切到新行：先睡到 readMinMs 预读小地图，再补睡剩余镜头时间，把计算重叠进动画里。
				const readSleep = Math.max(0, returnTime + readMinMs - mapNow);
				if (readSleep > 0) {
					sleep(readSleep);
					thisScript.keepScreen();
					mapSource = detectMapSource();
				}
				if (!mapSource) {
					lastMapReturnTime = returnTime;
					lastMapReturnSource = returnSource;
					return false;
				}
				const mayHuanxiOnReturn = started && labelClickStreak === 0
					&& detect(OP.HUANXI_AVAILABLE, '六道茨木_唤息可用', 98)
					&& !detect(OP.HUANXI_DARK, '六道茨木_唤息不可用', 98);
				let returnState = readMapState(true, mayHuanxiOnReturn);
				const clickSleep = Math.max(0, returnTime + returnMinMs - now());
				if (clickSleep > 0) {
					sleep(clickSleep);
				}
				// 只要在 readMinMs < returnMinMs 时提前预读过小地图，无论 clickSleep 是否 > 0，
				// 都必须刷新截屏到当前已停稳的最新帧再扫 3D 标签（避免 readMapState 耗时耗尽 clickSleep 后拿旧帧扫标签导致 label_miss）。
				if (clickSleep > 0 || readMinMs < returnMinMs) {
					thisScript.keepScreen();
					mapSource = detectMapSource();
					preReadBeforeSettle = !!returnState;
				}
				if (!mapSource) {
					lastMapReturnTime = returnTime;
					lastMapReturnSource = returnSource;
					return false;
				}
				// 预读阶段若为空且刚刷新了新帧，再补读一次。
				if ((!returnState || !returnState.reachable.length) && (clickSleep > 0 || readMinMs < returnMinMs)) {
					returnState = readMapState(true, mayHuanxiOnReturn);
					preReadBeforeSettle = false;
				}
				if (!returnState || !returnState.reachable.length) {
					const elapsed = now() - returnTime;
					if (elapsed < returnMinMs + D6I_MAP_RETURN_NULL_GRACE_MS) {
						lastMapReturnTime = returnTime;
						lastMapReturnSource = returnSource;
						return false;
					}
					// 超出宽限小地图仍读不出（如跑马灯遮挡/亮度异常）：放行给 3D 标签找色，绝不锁死 120s。
					lastMapReturnTime = 0;
					lastMapReturnSource = '';
					d6iConfirmMapReturn();
					frameMapState = null;
					verifyMapLabelUntil = now() + D6I_MAP_LABEL_VERIFY_WINDOW_MS;
				} else {
					lastMapReturnTime = 0;
					lastMapReturnSource = '';
					d6iConfirmMapReturn();
					// 复用本帧已解析的小地图结果，避免 d6iConfirmMapReturn 清缓存后同帧重读。
					frameMapState = returnState;
					if (now() - returnTime < returnMinMs + D6I_MAP_LABEL_VERIFY_WINDOW_MS) {
						verifyMapLabelUntil = now() + D6I_MAP_LABEL_VERIFY_WINDOW_MS;
					}
				}
			} else if (!frameMapState && (mapNow < nextClickTime || mapNow - mapPollTime < D6I_MAP_POLL_MS)) {
				return false;
			}
			mapPollTime = now();

			// ---- 主地图节点竖排名称：优先点击实测耗时最短的类型 ----
			if (labelClickStreak >= D6I_LABEL_RETRY_BEFORE_FALLBACK) {
				// 连点同一段标签仍未离图：本轮不再点标签，交给小地图兜底；下一轮重新允许标签。
				log('标签连续点击未生效，改用小地图兜底');
				labelClickStreak = 0;
			} else {
				// 唤息成功后只找宁息标签，省掉另外 4 种类型的多点找色。
				const scanOrder = preferSummonedNingxi ? ['宁息'] : D6I_MAP_ORDER;
				let { visibleTypes, labelPoints, labelType } = scanVisibleLabels(scanOrder);
				if (labelType) {
					let labelPoint = labelPoints[labelType];
					if (preferSummonedNingxi && labelPoints.宁息) {
						labelType = '宁息';
						labelPoint = labelPoints.宁息;
					}
					const allBattleLabels = visibleTypes.length === 1 && labelType === '鏖战';
					const maySummon = !preferSummonedNingxi && !labelPoints.宁息 && canTryHuanxi();
					// 只有一个标签且无法唤息、且本帧未预读小地图时，两步选路不会改变点击目标。
					const singleTypeMatches = !preferSummonedNingxi && !maySummon && !frameMapState && visibleTypes.length === 1
						? thisScript.findMultiColorEx(`六道茨木_节点_${labelType}`) : null;
					let state = preferSummonedNingxi
						? null
						: (frameMapState || (singleTypeMatches?.length === 1 ? null : readMapState(true, maySummon)));
					let stateCounts: { [type: string]: number } | null = null;
					let labelsAgree = false;
					const applyRouteFromState = (
						curState: D6CIMapState,
						curVisible: string[],
						curLabelPoints: { [type: string]: { x: number; y: number } },
						cachedSingleMatches: { x: number; y: number }[] | null,
					): {
						counts: { [type: string]: number };
						visibleCovered: boolean;
						agree: boolean;
						pickedType: string;
						pickedPoint: { x: number; y: number };
					} => {
						const counts = curState.reachable.reduce((types, node) => {
							types[node.type] = (types[node.type] || 0) + 1;
							return types;
						}, {} as { [type: string]: number });
						const visibleCovered = curVisible.every(type => counts[type] > 0);
						const agree = curVisible.length === Object.keys(counts).length && visibleCovered;
						let pickedType = curVisible[0];
						let pickedPoint = curLabelPoints[pickedType];
						if (agree && curState.lookahead) {
							const points = curVisible.reduce((result, type) => {
								const matches = counts[type] > 1
									? (cachedSingleMatches && curVisible.length === 1 ? cachedSingleMatches : thisScript.findMultiColorEx(`六道茨木_节点_${type}`))
									: [curLabelPoints[type]];
								for (const point of matches) result.push({ type, point });
								return result;
							}, [] as { type: string; point: { x: number; y: number } }[]).sort((a, b) => a.point.x - b.point.x);
							if (points.length === curState.reachable.length && points.every((match, i) => match.type === curState.reachable[i].type)) {
								const current = points.findIndex(match => match.type === pickedType && match.point.x === pickedPoint.x);
								const baseline = current >= 0 ? current : points.findIndex(match => match.type === pickedType);
								const target = pickD6CIRouteIndex(curState, baseline);
								if (target !== baseline) {
									pickedType = points[target].type;
									pickedPoint = points[target].point;
								}
							}
						}
						return { counts, visibleCovered, agree, pickedType, pickedPoint };
					};

					if (state && state.reachable.length > 0) {
						let routeEval = applyRouteFromState(state, visibleTypes, labelPoints, singleTypeMatches);
						// 预读小地图与停稳后的 3D 标签不一致时（极端慢退场读到旧行），立刻用当前新帧重读自愈。
						if (!routeEval.visibleCovered && preReadBeforeSettle) {
							const freshState = readMapState(true, maySummon);
							if (freshState && freshState.reachable.length > 0) {
								state = freshState;
								frameMapState = freshState;
								routeEval = applyRouteFromState(state, visibleTypes, labelPoints, singleTypeMatches);
							}
						}
						stateCounts = routeEval.counts;
						labelsAgree = routeEval.agree;
						const huanxiAvailable = maySummon && state.reachable.length < 4 && (state.lookahead || allBattleLabels);
						// 唤息点击的是固定按钮，不依赖全部 3D 标签坐标齐备；只要小地图覆盖所有可见标签即可安全评估唤息。
						if (huanxiAvailable && routeEval.visibleCovered && tryHuanxi(state)) return true;
						if (routeEval.agree) {
							labelType = routeEval.pickedType;
							labelPoint = routeEval.pickedPoint;
						}
					}
					// 唤息成功后，宁息标签缺失时改走小地图槽位。连续点失败后仍走原有兜底。
					if (!preferSummonedNingxi || labelType === '宁息') {
						if (now() < verifyMapLabelUntil) {
							const key = `六道茨木_节点_${labelType}`;
							const uniqueByMap = !!(stateCounts && stateCounts[labelType] === 1);
							const previous = uniqueByMap
								? null
								: (singleTypeMatches && labelType === visibleTypes[0]
									? singleTypeMatches : thisScript.findMultiColorEx(key)).slice().sort((a, b) => a.x - b.x);
							const radius = D6I_MAP_LABEL_VERIFY_RADIUS;
							const targetIdx = previous
								? previous.findIndex(point => Math.abs(point.x - labelPoint.x) <= 2 && Math.abs(point.y - labelPoint.y) <= 2)
								: -1;
							thisScript.keepScreen();
							if (!detectMapSource()) return false;
							let refreshed: { x: number; y: number } | null = null;
							let prevUniquePt = labelPoint;
							let prevFramePoints: { x: number; y: number }[] | null = null;
							if (uniqueByMap) {
								const pt = thisScript.findMultiColor(key, undefined, false, true);
								if (pt && Math.abs(pt.x - prevUniquePt.x) <= radius && Math.abs(pt.y - prevUniquePt.y) <= radius) {
									refreshed = pt;
								} else if (pt) {
									prevUniquePt = pt;
								}
							} else {
								const current = thisScript.findMultiColorEx(key).slice().sort((a, b) => a.x - b.x);
								prevFramePoints = current;
								// 仅当坐标已落稳（偏移 <= radius）才放行；单节点唯一且未移动超过容差也需检验停稳。
								refreshed = current.find(point => Math.abs(point.x - labelPoint.x) <= radius && Math.abs(point.y - labelPoint.y) <= radius) || null;
							}
							let settleTries = 0;
							// 首次复找发现偏移：原地短重试等镜头停稳，复用本帧小地图，避免退回主循环再读一次图。
							for (let retry = 1; !refreshed && retry <= D6I_MAP_LABEL_SHIFT_RETRIES; retry++) {
								sleep(D6I_MAP_LABEL_SHIFT_POLL_MS);
								thisScript.keepScreen();
								if (!detectMapSource()) return false;
								if (uniqueByMap) {
									const pt = thisScript.findMultiColor(key, undefined, false, true);
									if (pt && Math.abs(pt.x - prevUniquePt.x) <= radius && Math.abs(pt.y - prevUniquePt.y) <= radius) {
										refreshed = pt;
									} else if (pt) {
										prevUniquePt = pt;
									}
								} else {
									const nextPoints = thisScript.findMultiColorEx(key).slice().sort((a, b) => a.x - b.x);
									if (previous && prevFramePoints && targetIdx >= 0
											&& prevFramePoints.length === previous.length
											&& nextPoints.length === prevFramePoints.length) {
										const prevPt = prevFramePoints[targetIdx];
										const nextPt = nextPoints[targetIdx];
										if (Math.abs(nextPt.x - prevPt.x) <= radius && Math.abs(nextPt.y - prevPt.y) <= radius) {
											refreshed = nextPt;
										}
									} else if (prevFramePoints && prevFramePoints.length === 1 && nextPoints.length === 1) {
										if (Math.abs(nextPoints[0].x - prevFramePoints[0].x) <= radius
												&& Math.abs(nextPoints[0].y - prevFramePoints[0].y) <= radius) {
											refreshed = nextPoints[0];
										}
									}
									prevFramePoints = nextPoints;
								}
								if (refreshed) {
									settleTries = retry;
								}
							}
							if (!refreshed) {
								mapPollTime = 0;
								return true;
							}
							labelPoint = refreshed;
							// 若刚经历重试停稳或第一帧 3D 标签不全（如淬炼退场首帧漏扫混沌），在当前停稳帧重扫一次选最优目标。
							if (!preferSummonedNingxi && (settleTries > 0 || (state && !labelsAgree))) {
								const rescan = scanVisibleLabels(scanOrder);
								if (rescan.labelType) {
									visibleTypes = rescan.visibleTypes;
									labelPoints = rescan.labelPoints;
									labelType = rescan.labelType;
									labelPoint = rescan.labelPoints[labelType];
									if (state && state.reachable.length > 0) {
										const reEval = applyRouteFromState(state, visibleTypes, labelPoints, null);
										if (reEval.agree) {
											labelType = reEval.pickedType;
											labelPoint = reEval.pickedPoint;
										}
									}
								}
							}
						}
						return clickMapLabelPoint(labelType, labelPoint);
					}
				}
			}

			const maySummonFallback = !preferSummonedNingxi && canTryHuanxi();
			const state = frameMapState || readMapState(!preferSummonedNingxi, maySummonFallback);
			if (!state) {
				return false;
			}
			// 能完整读到主地图行，说明本局已经进入地图阶段。
			runProgress = true;

			const unknownNodes = state.nodes.filter(n => n.type === 'unknown');
			if (unknownNodes.length > 0) {
				const unknownNow = now();
				if (unknownFirstTime === 0 || unknownNow - unknownLastTime > D6I_UNKNOWN_CONT_GAP_MS) {
					unknownFirstTime = unknownNow;
					unknownNotified = false;
				}
				unknownLastTime = unknownNow;
				const unknownDuration = unknownNow - unknownFirstTime;
				if (!unknownNotified && unknownDuration >= D6I_UNKNOWN_NOTIFY_MS) {
					unknownNotified = true;
					const nodeText = state.nodes.map(n => `${d6ciMapColName(n.col)}${n.type}(ncc${n.score.toFixed(2)})`).join(' | ');
					log(`出现未知岛屿，暂停点击主地图；持续${unknownDuration}ms 节点: ${nodeText}`);
					thisScript.myToast('六道茨木：小地图出现未知岛屿，暂不点击主地图', 3000);
				}
				return false;
			}
			unknownNotified = false;
			unknownFirstTime = 0;
			unknownLastTime = 0;

			if (state.reachable.length === 0) return false;

			// 小地图兜底路径同样支持主动唤息与两步选路，保持策略一致。
			if (!preferSummonedNingxi && canTryHuanxi() && tryHuanxi(state)) return true;

			const priorities = preferSummonedNingxi ? { ...D6I_MAP_PRIORITY, 宁息: D6I_MAP_ORDER.length + 1 } : D6I_MAP_PRIORITY;
			const baseChoice = pickD6CIMapChoice(state, priorities);
			if (!baseChoice) {
				d6iLogOnce('mapChoice', '小地图未能选择目标节点（pickD6CIMapChoice 返回 null）');
				return false;
			}
			const routedIndex = !preferSummonedNingxi && state.lookahead
				? pickD6CIRouteIndex(state, baseChoice.index)
				: baseChoice.index;
			const choice = (routedIndex !== baseChoice.index && pickD6CIMapChoiceByIndex(state, routedIndex)) || baseChoice;

			const slotIndex = d6ciMapSlotIndex(choice.slot);
			const slotOp = thisOperator[OP.MAP_SLOTS];
			const slotOper = slotOp && slotOp.oper ? slotOp.oper[slotIndex] : null;

			// 标签位置会随布局变化：同一行/同一槽位每次失败后换下一个候选点，
			// 直到点中竖排名称（地图行变化或成功进岛后自然停止）。
			const sig = `${choice.count}:${state.reachable.map(n => n.type).join('/')}:${choice.slot}`;
			if (sig !== mapClickSig) {
				mapClickSig = sig;
				mapClickAttempt = 0;
			}
			const candidates = D6I_SLOT_CANDIDATES[choice.slot];
			let clickOper: number[][];
			let clickSource = '';
			if (candidates && candidates.length > 0) {
				const idx = mapClickAttempt % candidates.length;
				const pt = candidates[idx];
				const screenPoint = thisScript.helperBridge.helper.GetPoint(pt[0], pt[1], center);
				clickOper = [[
					screenPoint.x - 2,
					screenPoint.y - 2,
					screenPoint.x + 2,
					screenPoint.y + 2,
					260,
				]];
				clickSource = `候选${idx + 1}/${candidates.length}(${pt[0]},${pt[1]})`;
			} else if (slotOper) {
				clickOper = [slotOper];
				clickSource = '固定槽位';
			} else {
				d6iLogOnce('mapSlot', `主地图选择位 ${choice.slot}（下标${slotIndex}）未配置`);
				return false;
			}

			thisScript.regionClick(clickOper);
			mapClickAttempt++;
			labelClickStreak = 0;
			settleClickCount = 0;
			lastActiveTime = now();
			lastMapClickTime = now();
			log(`点击 ${choice.target.type}@${d6ciMapColName(choice.target.col)}，选择位=${choice.slot}(${choice.index + 1}/${choice.count})，方式=${clickSource}`);
			return true;
		};

		// 唤息期间在确认框/主地图上由本功能独占识别，避免通用结算功能抢点确认框或点击旧地图行；
		// 若画面被外部弹窗（如 003 悬赏协作）遮挡，则让出当前帧并顺延超时窗口，待弹窗关闭后继续完成唤息。
		const handleHuanxiPending = (): boolean => {
			const pending = huanxiPending;
			if (!pending) return false;
			const time = now();
			const externalFuncStamp = thisScript.lastFunc && thisScript.lastFunc !== D6I_ID && thisScript.lastFuncDateTime
				? thisScript.lastFuncDateTime.getTime()
				: 0;
			if (externalFuncStamp > pending.lastExternalFuncAt) {
				pending.lastExternalFuncAt = externalFuncStamp;
				const extended = Math.min(pending.startedAt + D6I_HUANXI_MAX_WAIT_MS, time + D6I_HUANXI_TIMEOUT_MS);
				if (extended > pending.deadlineAt) {
					pending.deadlineAt = extended;
				}
			}
			const { dialog, genericDialog, clicked } = tryConfirmHuanxiDialog(pending);
			if (clicked || dialog || genericDialog) return true;
			const mapSource = detectMapSource();
			// 只有确认回到主地图且确认框已消失才记 confirmed，避免悬赏等弹窗盖住确认框时误判已确认。
			if (pending.confirmClickAt && mapSource && !dialog && !genericDialog) pending.confirmed = true;
			const ningxiKey = '六道茨木_节点_宁息';
			// 唤息前本行不含宁息：确认后优先用 3D「宁息」标签跨帧稳定快确认，避开 3→4 节点小地图偶发 unknown 超时。
			// 从 confirmClickAt + (MIN_CONFIRM_MS - 300) 起追踪标签，把剩余解锁等待与 160ms 跨帧稳定合并成一觉，
			// 严格保证满 D6I_HUANXI_LABEL_MIN_CONFIRM_MS 后才落点点击，避免客户端输入锁定期吞掉点击导致 3.1s 冷却。
			if (mapSource && pending.confirmed && pending.confirmClickAt > 0
					&& time - pending.confirmClickAt >= D6I_HUANXI_LABEL_MIN_CONFIRM_MS - 300
					&& thisScript.multiFindColors[ningxiKey]) {
				const pt = thisScript.findMultiColor(ningxiKey, undefined, false, true);
				if (pt) {
					const unlockAt = pending.confirmClickAt + D6I_HUANXI_LABEL_MIN_CONFIRM_MS;
					let prevPt = pending.labelAt > 0 ? { x: pending.labelX, y: pending.labelY } : pt;
					let stablePt: { x: number; y: number } | null = null;
					if (time >= unlockAt && pending.labelAt > 0 && time - pending.labelAt >= D6I_HUANXI_LABEL_STABLE_MS
							&& Math.abs(pt.x - prevPt.x) <= D6I_HUANXI_LABEL_RADIUS
							&& Math.abs(pt.y - prevPt.y) <= D6I_HUANXI_LABEL_RADIUS) {
						stablePt = pt;
					} else {
						prevPt = pt;
						pending.labelX = pt.x;
						pending.labelY = pt.y;
						pending.labelAt = time;
						for (let check = 0; check < 2; check++) {
							const waitMs = check === 0
								? Math.max(D6I_HUANXI_LABEL_STABLE_MS, unlockAt - now())
								: D6I_HUANXI_LABEL_STABLE_MS;
							sleep(waitMs);
							thisScript.keepScreen();
							const nextSource = detectMapSource();
							if (!nextSource) {
								pending.labelAt = 0;
								return false;
							}
							const pt2 = thisScript.findMultiColor(ningxiKey, undefined, false, true);
							if (!pt2) {
								pending.labelAt = 0;
								break;
							}
							if (now() >= unlockAt
									&& Math.abs(pt2.x - prevPt.x) <= D6I_HUANXI_LABEL_RADIUS
									&& Math.abs(pt2.y - prevPt.y) <= D6I_HUANXI_LABEL_RADIUS) {
								stablePt = pt2;
								break;
							}
							prevPt = pt2;
							pending.labelX = pt2.x;
							pending.labelY = pt2.y;
							pending.labelAt = now();
						}
					}
					if (stablePt) {
						huanxiPending = null;
						preferSummonedNingxi = true;
						mapPollTime = 0;
						mapStateCache = null;
						return clickMapLabelPoint('宁息', stablePt);
					}
				} else {
					pending.labelAt = 0;
				}
			}
			// 3D 宁息标签长时间未见（如被粒子遮挡）时，改用小地图兜底确认，且不再因其他旧节点偶发 unknown 拒绝确认。
			if (mapSource && time - pending.startedAt >= D6I_HUANXI_MAP_FALLBACK_MS && time - mapPollTime >= D6I_HUANXI_STABLE_MS) {
				mapPollTime = time;
				// 唤息等待只需判断当前亮行是否出现「宁息」，跳过暗行 lookahead 识别可省 ~150~250ms/次。
				const state = readMapState(false, false);
				const row = state && mapRowSignature(state);
				const changed = !!(row && row !== pending.before && state.reachable.some(node => node.type === '宁息'));
				if (!changed) {
					pending.candidate = '';
				} else if (row !== pending.candidate) {
					// 首次看到含宁息的新行：原地短睡 D6I_HUANXI_STABLE_MS 跨帧复核，
					// 确认稳定后直接衔接进 handleMapNodes，省掉两次主循环等待。
					pending.candidate = row;
					pending.candidateAt = time;
					sleep(D6I_HUANXI_STABLE_MS);
					thisScript.keepScreen();
					const confirmMapSource = detectMapSource();
					const confirmState = confirmMapSource ? readMapState(false, false) : null;
					const confirmRow = confirmState && mapRowSignature(confirmState);
					if (confirmRow && confirmRow === row && confirmState.reachable.some(node => node.type === '宁息')) {
						huanxiPending = null;
						preferSummonedNingxi = true;
						mapPollTime = 0;
						mapStateCache = null;
						return handleMapNodes(confirmMapSource, confirmState);
					}
					pending.candidate = '';
				} else if (time - pending.candidateAt >= D6I_HUANXI_STABLE_MS) {
					huanxiPending = null;
					preferSummonedNingxi = true;
					mapPollTime = 0;
					mapStateCache = null;
					return handleMapNodes(mapSource, state);
				}
			} else if (!mapSource) {
				pending.candidate = '';
				pending.labelAt = 0;
			}
			// 仅在仍处于主地图（或上方确认框分支）时独占帧；画面被悬赏协作等外部弹窗盖住时让出给后续功能处理。
			if (time < pending.deadlineAt) return !!mapSource;
			const timedOutConfirmed = pending.confirmed;
			huanxiPending = null;
			mapPollTime = 0;
			mapStateCache = null;
			// 若确认已点出且当前地图已出现宁息，超时后仍优先点进刚召出的宁息，避免白花 300 铃铛点进神秘。
			if (timedOutConfirmed && mapSource && thisScript.multiFindColors[ningxiKey]
					&& thisScript.findMultiColor(ningxiKey, undefined, false, true)) {
				preferSummonedNingxi = true;
			}
			if (!mapSource) {
				thisScript.myToast('六道茨木：唤息后未回到地图，请检查当前界面');
				thisScript.rerun('__停止脚本__');
			}
			return true;
		};

		// ---- 重置本局统计 ----
		const startRun = () => {
			// 从点「开启」到本局出现第一个非开局界面之间，都属于同一次开局：
			// 过渡帧/点击重试再次命中「开启」时只点击、不重复统计。
			if (started && !runProgress) {
				return;
			}
			runStatsAnnounced = false;
			battleFailHandled = false;
			started = true;
			runProgress = false;
			mapStateCache = null;
			mapPollTime = 0;
			lastMapClickTime = 0;
			mapClickSig = '';
			mapClickAttempt = 0;
			labelClickStreak = 0;
			// 结算连点计数按“局”归零，防止连续点击未退出误判跨局累积。
			settleClickCount = 0;
			lastSettleClickTime = 0;
			lastActiveTime = now();
			lastMapReturnTime = 0;
			lastMapReturnSource = '';
			verifyMapLabelUntil = 0;
			huanxiUsedOnRow = false;
			preferSummonedNingxi = false;
			huanxiPending = null;
			lastCardClickTime = 0;
			lastNingxiClickTime = 0;
			lastRightLeaveClickTime = 0;
			lastLineupLockTime = 0;
			lineupLockRetry = 0;
			unknownNotified = false;
			unknownFirstTime = 0;
			unknownLastTime = 0;
			currentBegin = now();
			bossStartTime = 0;
			if (!beginTime) beginTime = now();
			times = (times || 0) + 1;
			log(`本局开始（第${times}局）`);
		};

		// 本局统计只播报/推送一次：在通关统计界面触发（玩家能看到统计的那一刻），
		// 若漏掉统计界面，则在获得奖励面板补一次。
		// currentBegin 为 0 表示本会话还没点「开启」开过局（例如启动时停在上一局遗留的
		// 结算/统计界面），此时只点掉界面，不记假通关、不触发 overTimes 切换。
		const announceRunStats = () => {
			if (runStatsAnnounced) return;
			if (!currentBegin) return;
			runStatsAnnounced = true;
			thisConf.overTimes = Math.floor(Number(thisConf.overTimes) || 0);
			const time = now();
			const currentCost = Math.floor((time - (currentBegin || time)) / 1000);
			const cost = ((time - (beginTime || time)) / 1000 / 60).toFixed(2);
			const costAvg = Math.floor((time - (beginTime || time)) / 1000 / (times || 1));
			let toLog = `通关次数: ${times || 0}次, 本次通关时间: ${currentCost}秒, 平均通关时间: ${costAvg}秒, 总通关时间: ${cost}分`;
			if (thisConf.overTimes && times >= thisConf.overTimes) {
				toLog = `[${thisScript.schemeHistory.map(item => item.schemeName).join('、')}]已够次数，请查看。` + toLog;
			}
			thisScript.myToast(toLog);
			if (thisConf.pushResult) {
				thisScript.doPush(thisScript, {
					text: toLog,
					before() {
						thisScript.myToast('正在上传数据');
					}
				});
				sleep(2000);
			}
		};

		// 选卡点击后的原地快轮询：
		// - 混沌精英有 2 轮奖励（面板标题「请选择第 1/2 轮」→「第 2/2 轮」），
		//   主循环每圈约 600ms，原地 120ms 轮询可把第 2 轮选卡提前约 0.6~1.2s；
		// - 战斗后的宁息回血面板也在这里顺手点掉，省掉再等主循环一圈（约 0.3~0.5s）。
		// - 卡面重新出现且距上次点击 >=400ms 时补点（最多 4 次：首次点到第 2 轮约需 2~3 次尝试，
		//   点空了靠后续补点兜底；面板关闭后 desc 不再命中，不会无限连点）。
		const pollAfterCardPick = (): void => {
			const t0 = now();
			let picks = 1;
			while (now() - t0 < D6I_CARD_POLL_TIMEOUT_MS) {
				sleep(D6I_CARD_POLL_MS);
				thisScript.keepScreen();
				// 宁息回血 / 战后获得奖励面板优先：出现即点掉（兼容无副标题的 150/100 万相铃弹窗）。
				if (now() - lastNingxiClickTime >= D6I_NINGXI_CLICK_LOCK_MS) {
					if (oper([OP.NINGXI_SKIP, OP.REWARD_SKIP], '六道茨木_选卡后_回血')) {
						lastNingxiClickTime = now();
						d6iMarkMapReturn('ningxi', now());
						return;
					}
				}
				// 已直接退回主地图或进入首领挑战页（无回血面板时）立刻早退，避免空等满 1800ms。
				if (detectMapSource() || detect(OP.BOSS_CHALLENGE, '六道茨木_选卡后_首领检测')) {
					return;
				}
				if (picks >= 4) continue;
				if (now() - lastCardClickTime < D6I_CARD_POLL_MIN_GAP_MS) continue;
				if (!detect(OP.CARD_FIXED_PICK, '六道茨木_选卡后_下一轮检测')) continue;
				const cardOp = thisOperator[OP.CARD_FIXED_PICK];
				if (!cardOp || !cardOp.oper || !cardOp.oper.length) return;
				thisScript.regionClick(cardOp.oper as any);
				lastCardClickTime = now();
				picks++;
				log(`选卡：补点第${picks}轮万相之赐`);
			}
		};

		// 战斗挑战（含锁定阵容检查）：主识别链与选怪/选精英后快轮询共用。
		const tryBattleChallenge = (): 'none' | 'wait' | 'locked' | 'clicked' => {
			if (!detect(OP.BATTLE_CHALLENGE, '六道茨木_挑战检测')) return 'none';
			const lineupUnlocked = detect(OP.BATTLE_LINEUP_UNLOCKED, '六道茨木_锁定阵容_未锁')
					&& !detect(OP.BATTLE_LINEUP_LOCKED, '六道茨木_锁定阵容_已锁');
			if (lineupUnlocked) {
				const lockGap = now() - lastLineupLockTime;
				if (lastLineupLockTime > 0 && lockGap < 800) {
					return 'wait';
				}
				if (lineupLockRetry < 2 && oper([OP.BATTLE_LINEUP_UNLOCKED], '六道茨木_勾选锁定阵容')) {
					lastLineupLockTime = now();
					lineupLockRetry++;
					log(`战斗前勾选锁定阵容（第${lineupLockRetry}次）`);
					return 'locked';
				}
			}
			if (oper([OP.BATTLE_CHALLENGE], '六道茨木_挑战')) {
				lineupLockRetry = 0;
				return 'clicked';
			}
			return 'none';
		};

		// 选怪/选精英后原地快轮询「挑战」，先立刻测一帧再短睡轮询，避开主循环一圈空等。
		const pollBattleChallenge = (): void => {
			const t0 = now();
			for (let first = true; first || now() - t0 < D6I_SELECT_CHALLENGE_TIMEOUT_MS; first = false) {
				if (!first) sleep(D6I_SELECT_CHALLENGE_POLL_MS);
				thisScript.keepScreen();
				const res = tryBattleChallenge();
				if (res === 'clicked' || res === 'locked') return;
			}
		};

		// 开局确定性连跳短轮询（超时即退出由主循环接管）。
		const pollStartNext = (opIndex: number, name: string, onMatched: () => void, timeout = D6I_START_CHAIN_TIMEOUT_MS, pollMs = D6I_START_CHAIN_POLL_MS): boolean => {
			const t0 = now();
			while (now() - t0 < timeout) {
				sleep(pollMs);
				thisScript.keepScreen();
				if (oper([opIndex], name)) {
					onMatched();
					return true;
				}
			}
			return false;
		};

		// 初始技能选中后标记开局进图保护，防止 3D 岛屿右滑过程中拿旧坐标点空。
		const onInitSkillPicked = (): void => {
			d6iMarkMapReturn('start_skill', now());
		};

		// 上阵开启后原地串联：法器三选一 → 初始技能三选一，省掉开局链多次主循环往返。
		const runStartDeployChain = (): void => {
			pollStartNext(OP.WEAPON_PICK, '六道茨木_法器-金刚杵', () => {
				pollStartNext(OP.INIT_SKILL, '六道茨木_初始技能-大妖威势', () => {
					onInitSkillPicked();
				});
			});
		};

		// ===================== 五、识别链 =====================

		if (huanxiPending) return handleHuanxiPending();

		// ---- 开局：入口开启 → 确定 → 上阵开启 → 法器 → 初始技能 ----
		// 入口/上阵两个「开启」按钮：任一命中都点击，并按“本局开始”重置统计。
		// startRun 内部对“已开始但尚无进展”的重复命中会忽略，所以过渡帧重复点击不会重复计数。
		if (oper([OP.START_DEPLOY], '六道茨木_上阵开启')) {
			startRun();
			runStartDeployChain();
			return true;
		}
		if (oper([OP.START], '六道茨木_入口开启')) {
			return true;
		}
		// 试炼式神默认已选中：直接点「确定」，并原地串联「开启 x60 → 法器 → 初始技能」。
		if (oper([OP.CONFIRM_SHIKIGAMI], '六道茨木_确定试炼式神')) {
			pollStartNext(OP.START_DEPLOY, '六道茨木_上阵开启', () => {
				startRun();
				runStartDeployChain();
			});
			return true;
		}
		// 法器三选一：固定最左「金刚杵」（视频选择），并原地短轮询初始技能。
		if (oper([OP.WEAPON_PICK], '六道茨木_法器-金刚杵')) {
			pollStartNext(OP.INIT_SKILL, '六道茨木_初始技能-大妖威势', () => {
				onInitSkillPicked();
			});
			return true;
		}
		// 初始技能三选一：固定最右「大妖威势」（视频选择）。
		if (oper([OP.INIT_SKILL], '六道茨木_初始技能-大妖威势')) {
			onInitSkillPicked();
			return true;
		}

		// ---- 淬炼「以"德"服人」确认弹窗兜底：先于 002_退出结算 拦截并点「取消」----
		if (oper([OP.QUENLIAN_FIGHT_CANCEL], '六道茨木_淬炼战斗弹窗-取消')) {
			log('淬炼战斗确认弹窗：点取消');
			return true;
		}

		// ---- 万相铃不足进入宁息确认弹窗兜底：先于 002_退出结算 快速点「进入」----
		if (oper([OP.NINGXI_ENTER_CONFIRM], '六道茨木_宁息余额不足-进入')) {
			return true;
		}

		// 右下角「离开」与主地图「唤息」位置重合：离开后的过渡帧里再命中会把第二次点击打到唤息。
		const rightLeaveCoolingDown = lastRightLeaveClickTime > 0
			&& now() - lastRightLeaveClickTime < D6I_RIGHT_LEAVE_COOLDOWN_MS;

		// ---- 宁息之屿-商店：不买不刷新，直接点右下「离开」----
		if (!rightLeaveCoolingDown) {
			if (oper([OP.NINGXI_SHOP], '六道茨木_宁息商店-离开')) {
				lastRightLeaveClickTime = now();
				d6iMarkMapReturn('ningxi_shop', now());
				log('宁息商店：直接离开');
				return true;
			}
		} else if (detect(OP.NINGXI_SHOP, '六道茨木_宁息商店_锁检测')) {
			return true;
		}

		// ---- 宁息之屿-回血/战后获得奖励面板：点面板空白处关闭（兼容有/无「放弃奖励，恢复式神生命值」副标题）----
		if (now() - lastNingxiClickTime >= D6I_NINGXI_CLICK_LOCK_MS) {
			if (oper([OP.NINGXI_SKIP, OP.REWARD_SKIP], '六道茨木_宁息-点空白关闭')) {
				lastNingxiClickTime = now();
				d6iMarkMapReturn('ningxi', now());
				log('宁息：关闭获得奖励/回血面板');
				return true;
			}
		} else if (detect(OP.NINGXI_SKIP, '六道茨木_宁息_锁检测') || detect(OP.REWARD_SKIP, '六道茨木_获得奖励_锁检测')) {
			return true;
		}

		// ---- 神秘之屿：不仿造/不转换，直接点左上返回 ----
		if (oper([OP.MYSTERY_EXIT], '六道茨木_神秘-返回')) {
			d6iMarkMapReturn('mystery', now());
			log('神秘之屿：直接返回');
			return true;
		}

		// ---- 淬炼之屿：不赌，直接点右下「离开」----
		if (!rightLeaveCoolingDown) {
			if (oper([OP.QUENLIAN_EXIT], '六道茨木_淬炼-离开')) {
				lastRightLeaveClickTime = now();
				d6iMarkMapReturn('quenlian', now());
				log('淬炼之屿：直接离开');
				return true;
			}
		} else if (detect(OP.QUENLIAN_EXIT, '六道茨木_淬炼_锁检测')) {
			return true;
		}

		// ---- 主地图：两步选路，满足条件时主动唤息 ----
		const mapSource = detectMapSource();
		if (mapSource) {
			if (handleMapNodes(mapSource)) return true;
			return false;
		}

		// ---- 首领挑战：看到就打（不做通关条件判断）----
		// 首领超时只在「首领挑战界面仍可见」时计时：进入战斗后本功能一般不被调用，
		// 旧的绝对时间判断会在战斗结束、结算帧被调用时立刻误判超时并停止脚本。
		const bossDetected = detect(OP.BOSS_CHALLENGE, '六道茨木_首领挑战检测');
		if (bossDetected) {
			if (!bossStartTime) {
				bossStartTime = now();
				log('进入首领挑战');
			}
			if (now() - bossStartTime > D6I_BOSS_TIMEOUT_MS) {
				const msg = `首领挑战界面超过${Math.round(D6I_BOSS_TIMEOUT_MS / 1000)}秒未进入战斗，停止脚本`;
				log(msg);
				bossStartTime = 0;
				thisScript.myToast(msg);
				thisScript.rerun('__停止脚本__');
				return true;
			}
			oper([OP.BOSS_CHALLENGE], '六道茨木_首领挑战');
			return true;
		}
		// 首领页已消失（进战斗/已离开），清掉计时，避免下次调用时拿旧时间误判。
		bossStartTime = 0;

		// ---- 挑战：先于精英/选怪判定（选中后标题仍在，但挑战按钮已出现）----
		if (tryBattleChallenge() !== 'none') return true;

		// ---- 混沌之屿-幸运宝匣：直接离开（不参与）----
		// 必须放在混沌精英之前：两者左上都是「混沌之屿」，宝匣界面没有右下「挑战」，
		// 若先走精英会在空地乱点。宝匣 desc 只用静态 HUD（标题 + 离开），不受开箱状态影响。
		if (!rightLeaveCoolingDown) {
			if (oper([OP.CHAOS_CHEST], '六道茨木_混沌_幸运宝匣-离开')) {
				lastRightLeaveClickTime = now();
				d6iMarkMapReturn('chaos_chest', now());
				log('混沌宝匣：直接离开');
				return true;
			}
		} else if (detect(OP.CHAOS_CHEST, '六道茨木_混沌宝匣_锁检测')) {
			return true;
		}

		// ---- 混沌之屿：精英 ----
		if (oper([OP.CHAOS_ELITE], '六道茨木_混沌_精英')) {
			pollBattleChallenge();
			return true;
		}

		// ---- 鏖战之屿：选择怪物 ----
		if (oper([OP.BATTLE_SELECT_MONSTER], '六道茨木_鏖战_选择怪物')) {
			pollBattleChallenge();
			return true;
		}

		// ---- 选卡界面：固定点第 4 张「万相之赐」，不识别卡面、不刷新、无三选一 ----
		// 点击锁覆盖界面关闭动画，避免同一屏重复点击。
		if (now() - lastCardClickTime < D6I_CARD_CLICK_LOCK_MS) {
			if (detect(OP.CARD_FIXED_PICK, '六道茨木_选卡_锁检测')) return true;
		}
		if (oper([OP.CARD_FIXED_PICK], '六道茨木_选卡-万相之赐')) {
			lastCardClickTime = now();
			d6iMarkMapReturn('card', now());
			log('选卡：固定点第4张万相之赐');
			// 精英第 2 轮选卡 / 战斗后回血面板：原地快轮询处理，避开主循环 600ms 一圈的延迟。
			pollAfterCardPick();
			return true;
		}

		// ---- 战斗失败：放弃前行 / 确定放弃（只收尾一次）----
		const recordBattleFail = () => {
			if (battleFailHandled) return;
			battleFailHandled = true;
			bossStartTime = 0;
			started = false;
			const msg = '首领战失败，脚本停止';
			log(msg);
			thisScript.myToast(msg);
			sleep(1500);
			thisScript.rerun('__停止脚本__');
		};
		if (oper([OP.BATTLE_FAIL_GIVEUP], '六道茨木_战斗失败_放弃前行')) {
			recordBattleFail();
			return true;
		}
		if (oper([OP.BATTLE_FAIL_CONFIRM], '六道茨木_战斗失败_确定放弃')) {
			recordBattleFail();
			return true;
		}

		// ---- 通关统计界面处理（主识别链与结算弹窗后快轮询共用）----
		const finishStatsContinue = (): boolean => {
			const settleNow = now();
			if (settleNow - lastSettleClickTime > D6I_SETTLE_CLICK_RESET_MS) settleClickCount = 0;
			settleClickCount++;
			lastSettleClickTime = settleNow;
			if (settleClickCount > 6) {
				const msg = '通关统计界面连续点击未退出，停止脚本';
				log(msg);
				thisScript.myToast(msg);
				thisScript.rerun('__停止脚本__');
				return true;
			}
			bossStartTime = 0;
			announceRunStats();
			log('通关统计：点击空白处继续');
			thisConf.overTimes = Math.floor(Number(thisConf.overTimes) || 0);
			if (thisConf.overTimes && times > 0 && times >= thisConf.overTimes) {
				started = false;
				thisScript.rerun(thisConf.next_scheme);
				sleep(3000);
				return true;
			}
			started = false;
			// 原地短轮询入口「开启」，省掉主循环往返空等。
			pollStartNext(OP.START, '六道茨木_入口开启', () => {}, D6I_SETTLE_START_TIMEOUT_MS, D6I_SETTLE_POLL_MS);
			return true;
		};

		// ---- 结算：获得奖励面板（兼容 2 排与 3 排弹窗，抢在 002_退出结算 前快速关闭）----
		if (detect(OP.BLESSING_USE, '六道茨木_万相赐福_双倍掉落', D6_BLESSING_COLOR_SIMILAR)) {
			const blessing = thisOperator[OP.BLESSING_USE];
			if (blessing && blessing.oper && blessing.oper.length) {
				thisScript.regionClick(blessing.oper as any);
				lastActiveTime = now();
				runProgress = true;
				log('战后双倍掉落弹窗命中，点击使用万相赐福');
				return true;
			}
		}

		if (oper([OP.SETTLE_DONE, OP.SETTLE_DONE_TALL], '六道茨木_结算_完成')) {
			const settleNow = now();
			if (settleNow - lastSettleClickTime > D6I_SETTLE_CLICK_RESET_MS) settleClickCount = 0;
			settleClickCount++;
			lastSettleClickTime = settleNow;
			if (settleClickCount > 6) {
				const msg = '获得奖励面板连续点击未关闭，停止脚本';
				log(msg);
				thisScript.myToast(msg);
				thisScript.rerun('__停止脚本__');
				return true;
			}
			bossStartTime = 0;
			announceRunStats();
			// 关闭「获得奖励」后会露出后面的「通关统计」页面：原地短轮询直接点掉统计并衔接下一局/切方案。
			let statsHandled = false;
			pollStartNext(OP.STATS_CONTINUE, '六道茨木_统计-点击空白继续', () => {
				statsHandled = true;
				finishStatsContinue();
			}, D6I_SETTLE_STATS_TIMEOUT_MS, D6I_SETTLE_POLL_MS);
			if (!statsHandled) {
				thisConf.overTimes = Math.floor(Number(thisConf.overTimes) || 0);
				if (thisConf.overTimes && times > 0 && times >= thisConf.overTimes) {
					started = false;
					thisScript.rerun(thisConf.next_scheme);
					sleep(3000);
					return true;
				}
				started = false;
			}
			return true;
		}

		// ---- 通关统计界面：点击空白处继续 ----
		if (oper([OP.STATS_CONTINUE], '六道茨木_统计-点击空白继续')) {
			return finishStatsContinue();
		}

		return false;
	}
}
