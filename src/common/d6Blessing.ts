import { IFuncOperatorOrigin } from '@/interface/IFunc';

export type D6BlessingLayout = 'center' | 'xiang';
export type D6BlessingColor = readonly [number, number, number];

type D6BlessingPoint = readonly [x: number, y: number, color: number];
// 万相赐福双倍弹窗：图标和按钮色在截图中稳定，弹窗底色会随地图变化。
// 香行域弹窗的宝箱向右上偏移约 5×12px，按钮向右偏移约 7px。
export const D6_BLESSING_DETECTION_POINTS: Record<D6BlessingLayout, readonly D6BlessingPoint[]> = {
	center: [
		[616, 336, 0x8b62a3],
		[653, 336, 0x8d64a5],
		[631, 349, 0x5a4273],
		[662, 376, 0xf8e627],
		[730, 444, 0xf3b25e],
	],
	xiang: [
		[621, 324, 0x8b62a3],
		[658, 324, 0x8d64a5],
		[636, 337, 0x5a4273],
		[667, 364, 0xf8e627],
		[737, 444, 0xf3b25e],
	],
};

export const D6_BLESSING_CLICK_RECTS: Record<D6BlessingLayout, readonly [number, number, number, number]> = {
	center: [674, 432, 786, 459],
	xiang: [681, 432, 793, 459],
};
export const D6_BLESSING_COLOR_SIMILAR = 88;

/** 每次创建独立 operator，避免 Script 初始化时坐标转换相互污染。 */
export function createD6BlessingOperator(layout: D6BlessingLayout): IFuncOperatorOrigin {
	const colorPoints: [number, number, number, number][] = D6_BLESSING_DETECTION_POINTS[layout]
		.map(([x, y, color]) => [1, x, y, color]);

	return {
		desc: [1280, 720, colorPoints],
		oper: [[1, 1280, 720, ...D6_BLESSING_CLICK_RECTS[layout], 700]],
		notForCnt: true,
	};
}

/** 离线验证实机截图中的双倍弹窗取色点，不依赖 Auto.js 或设备。 */
export function matchesD6BlessingDialog(
	getPixel: (x: number, y: number) => D6BlessingColor | null,
	layout: D6BlessingLayout,
	similar = D6_BLESSING_COLOR_SIMILAR,
): boolean {
	const threshold = Math.round(255 * (100 - similar) / 100);
	return D6_BLESSING_DETECTION_POINTS[layout].every(([x, y, expected]) => {
		const actual = getPixel(x, y);
		if (!actual) return false;
		const r = (expected >> 16) & 0xff;
		const g = (expected >> 8) & 0xff;
		const b = expected & 0xff;
		return Math.max(Math.abs(actual[0] - r), Math.abs(actual[1] - g), Math.abs(actual[2] - b)) <= threshold;
	});
}
