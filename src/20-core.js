// ── core：状态、颜色算法、CSS 注入、API、金丝雀 ──────────────────────────
// 关键设计：所有视觉改动都收敛到「CSS 变量 + 一个隔离舞台层」两件事。
// 不改宿主 DOM 结构、不移动节点、不覆盖内联样式，因此任何一步失败都能
// 通过 removeStyle()/removeStage() 瞬间回到原生外观。

var PANEL_ID = 'aether-theme';
var STORAGE_KEY = 'dsh-aether:prefs:v1';
var VERSION = '1.3.4';

var A = {
	ctx: null,
	ready: false,
	host: { ok: false, version: '', wallpapers: [], diag: null },
	cfg: null,
	defaults: null,
	styleEl: null,
	stageEl: null,
	layerEls: [],
	scanEl: null,
	canary: { strikes: 0, lost: {}, disabled: false, lastRun: 0, armed: false },
	// 窗口失焦 / 不可见时暂停一切装饰性绘制（视频解码、小生物动画、鲸鱼、流星）
	idle: { paused: false, idleTimer: null },
	rotationTimer: null,
	derived: null,
	services: {},
	token: '',
	mediaToken: '',
	flags: { reduceMotion: false, dark: true },
	lastDiag: null,
	lastUpload: 0,
	// 面板顶部的一行提示（上传进度 / 失败原因 / 诊断按钮反馈）。
	// 以前叫 A.bgUploadState —— 名字只对背景上传有意义，后来被诊断页复用成通用提示，
	// 属于「全局变量当消息总线」，这里正名为 toast 并提供唯一入口 toast()。
	toast: '',
	subscribers: [],
	startedAt: Date.now(),
	logs: [],
};

function pushLog(level, message, meta) {
	try {
		A.logs.push({ t: Date.now(), level: level, message: message, meta: meta });
		if (A.logs.length > 120) A.logs.splice(0, A.logs.length - 120);
	} catch (error) { /* ignore */ }
}

// ── 数字/颜色工具 ───────────────────────────────────────────────────────
function clamp(value, min, max) {
	var n = Number(value);
	if (!Number.isFinite(n)) n = min;
	return Math.min(max, Math.max(min, n));
}

function parseColor(input) {
	var text = String(input || '').trim();
	var hex = /^#([0-9a-f]{3,8})$/i.exec(text);
	if (hex) {
		var raw = hex[1];
		if (raw.length === 3 || raw.length === 4) {
			raw = raw.split('').map(function (ch) { return ch + ch; }).join('');
		}
		if (raw.length === 6 || raw.length === 8) {
			return {
				r: parseInt(raw.slice(0, 2), 16),
				g: parseInt(raw.slice(2, 4), 16),
				b: parseInt(raw.slice(4, 6), 16),
				a: raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1,
			};
		}
	}
	var rgb = /^rgba?\(([^)]+)\)$/i.exec(text);
	if (rgb) {
		var parts = rgb[1].split(/[,/\s]+/).filter(Boolean).map(Number);
		if (parts.length >= 3 && parts.every(function (n) { return Number.isFinite(n); })) {
			return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? clamp(parts[3], 0, 1) : 1 };
		}
	}
	return { r: 128, g: 128, b: 128, a: 1 };
}

/** 统一把 hex 字符串 / 残缺对象转成安全颜色对象，杜绝 NaN 传导。 */
function asColor(c) {
	if (typeof c === 'string') return parseColor(c);
	if (!c || !Number.isFinite(c.r) || !Number.isFinite(c.g) || !Number.isFinite(c.b)) {
		return { r: 0, g: 0, b: 0, a: 1 };
	}
	return c;
}

function toHex(c) {
	var r = Math.round(clamp(c.r, 0, 255));
	var g = Math.round(clamp(c.g, 0, 255));
	var b = Math.round(clamp(c.b, 0, 255));
	return '#' + [r, g, b].map(function (n) { return n.toString(16).padStart(2, '0'); }).join('');
}

function rgba(c, alpha) {
	var a = alpha === undefined ? (c.a === undefined ? 1 : c.a) : clamp(alpha, 0, 1);
	return 'rgba(' + Math.round(c.r) + ', ' + Math.round(c.g) + ', ' + Math.round(c.b) + ', ' + (Math.round(a * 1000) / 1000) + ')';
}

/** WCAG 2.1 相对亮度。 */
function luminance(input) {
	var c = asColor(input);
	var channels = [c.r, c.g, c.b].map(function (v) {
		var s = clamp(v, 0, 255) / 255;
		return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	});
	return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** WCAG 对比度：两色之间 1~21。 */
function contrastRatio(a, b) {
	var la = luminance(a);
	var lb = luminance(b);
	var hi = Math.max(la, lb);
	var lo = Math.min(la, lb);
	return (hi + 0.05) / (lo + 0.05);
}

function mixColor(a, b, amount) {
	var ca = asColor(a);
	var cb = asColor(b);
	var t = clamp(amount, 0, 1);
	return {
		r: ca.r + (cb.r - ca.r) * t,
		g: ca.g + (cb.g - ca.g) * t,
		b: ca.b + (cb.b - ca.b) * t,
		a: (ca.a === undefined ? 1 : ca.a) + ((cb.a === undefined ? 1 : cb.a) - (ca.a === undefined ? 1 : ca.a)) * t,
	};
}

/** 把颜色按 alpha 混合到另一色上（等价于在背景上看到的有效色）。 */
function composite(fg, bg) {
	var f = asColor(fg);
	var alpha = f.a === undefined ? 1 : f.a;
	return mixColor(bg, f, alpha);
}

function shiftColor(input, delta) {
	var c = asColor(input);
	var target = delta >= 0 ? { r: 255, g: 255, b: 255, a: 1 } : { r: 0, g: 0, b: 0, a: 1 };
	return mixColor(c, target, Math.abs(delta));
}

function rotateHue(input, degrees) {
	var c = asColor(input);
	var r = c.r / 255;
	var g = c.g / 255;
	var b = c.b / 255;
	var max = Math.max(r, g, b);
	var min = Math.min(r, g, b);
	var l = (max + min) / 2;
	var s = max === min ? 0 : l < 0.5 ? (max - min) / (max + min) : (max - min) / (2 - max - min);
	var h = 0;
	if (max !== min) {
		var d = max - min;
		if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
		else if (max === g) h = ((b - r) / d + 2) / 6;
		else h = ((r - g) / d + 4) / 6;
	}
	var hue = (h + degrees / 360 + 1) % 1;
	var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	var p = 2 * l - q;
	function hueTo(channel) {
		if (channel < 0) channel += 1;
		if (channel > 1) channel -= 1;
		if (channel < 1 / 6) return p + (q - p) * 6 * channel;
		if (channel < 1 / 2) return q;
		if (channel < 2 / 3) return p + (q - p) * (2 / 3 - channel) * 6;
		return p;
	}
	return {
		r: hueTo(hue + 1 / 3) * 255,
		g: hueTo(hue) * 255,
		b: hueTo(hue - 1 / 3) * 255,
		a: 1,
	};
}

/**
 * WCAG 动态反解：在给定有效背景色上，为目标对比度选一个前景色。
 * 优先保黑/白（原生观感），两者都不达标时取更接近的并标记 needsFallback，
 * 由调用方（ensureContrast）去调整面板不透明度兜底。
 */
function solveForeground(bg, target, prefer) {
	var white = { r: 255, g: 255, b: 255, a: 1 };
	var black = { r: 0, g: 0, b: 0, a: 1 };
	var cw = contrastRatio(bg, white);
	var cb = contrastRatio(bg, black);
	var threshold = target || 7;
	if (prefer === 'dark' && cb >= threshold) return { color: black, ok: true, ratio: cb };
	if (prefer !== 'dark' && cw >= threshold) return { color: white, ok: true, ratio: cw };
	if (cb >= threshold) return { color: black, ok: true, ratio: cb };
	if (cw >= threshold) return { color: white, ok: true, ratio: cw };
	return { color: cw >= cb ? white : black, ok: false, ratio: Math.max(cw, cb) };
}

/**
 * 对比度兜底：面板半透明时，先算「面板叠在壁纸上」的有效色；如果目标对比度
 * 达不到，就把面板不透明度往 1 推，直到达标（最多推到 1）。返回最终 alpha。
 */
function ensureContrast(panelColor, panelAlpha, wallpaperColor, inkColor, target) {
	var alpha = clamp(panelAlpha, 0, 1);
	var wanted = target || 7;
	for (var i = 0; i < 40; i += 1) {
		var effective = composite({ r: panelColor.r, g: panelColor.g, b: panelColor.b, a: alpha }, wallpaperColor);
		if (contrastRatio(effective, inkColor) >= wanted) return alpha;
		if (alpha >= 1) return 1;
		alpha = Math.min(1, alpha + 0.025);
	}
	return 1;
}

/** 最终自检：算出来的文字色如果在底色上看不清（对比度 < 3），强制回退到纯白/纯黑。 */
function finalInk(labelHex, bgColor) {
	var ink = parseColor(labelHex);
	if (contrastRatio(bgColor, ink) >= 3) return labelHex;
	var decision = solveForeground(bgColor, 4.5, luminance(asColor(bgColor)) < 0.5 ? undefined : 'dark');
	return toHex(decision.color);
}

/**
 * 可读强调色：把主色按目标对比度校准到指定底色上。
 * 壁纸取色可能给出很暗/很亮的主色，直接用会在侧栏选中行、光标、图标上「消失」。
 */
function readableOn(accentInput, bgInput, target) {
	var accent = asColor(accentInput);
	var bg = asColor(bgInput);
	var wanted = target || 4.5;
	if (contrastRatio(bg, accent) >= wanted) return toHex(accent);
	var toward = luminance(bg) < 0.5 ? { r: 255, g: 255, b: 255, a: 1 } : { r: 0, g: 0, b: 0, a: 1 };
	var best = accent;
	for (var i = 1; i <= 20; i += 1) {
		var candidate = mixColor(accent, toward, i / 20);
		if (contrastRatio(bg, candidate) >= wanted) return toHex(candidate);
		best = candidate;
	}
	return toHex(best);
}

/** 强调底上的文字色：浅底给深字、深底给白字，保证 ≥ 4.5:1。 */
function inkOn(accentInput, target) {
	var accent = asColor(accentInput);
	var wanted = target || 4.5;
	var black = { r: 11, g: 15, b: 22, a: 1 };
	var white = { r: 255, g: 255, b: 255, a: 1 };
	if (contrastRatio(accent, black) >= wanted) return toHex(black);
	if (contrastRatio(accent, white) >= wanted) return toHex(white);
	return toHex(solveForeground(accent, wanted).color);
}

/** 从壁纸采样平均亮度 + 主色（缩小到 48x48 后按 4bit/通道取众数桶）。 */
function sampleImage(source) {
	return new Promise(function (resolve) {
		var img = new Image();
		img.crossOrigin = 'anonymous';
		img.onload = function () {
			try {
				var w = 48;
				var h = Math.max(1, Math.round(48 * (img.naturalHeight || 1) / (img.naturalWidth || 1)));
				var canvas = document.createElement('canvas');
				canvas.width = w;
				canvas.height = h;
				var context = canvas.getContext('2d', { willReadFrequently: true });
				context.drawImage(img, 0, 0, w, h);
				var data = context.getImageData(0, 0, w, h).data;
				var sum = { r: 0, g: 0, b: 0 };
				var buckets = {};
				var pixels = 0;
				for (var i = 0; i < data.length; i += 4) {
					var r = data[i];
					var g = data[i + 1];
					var b = data[i + 2];
					sum.r += r; sum.g += g; sum.b += b;
					pixels += 1;
					var key = (r >> 4) + ',' + (g >> 4) + ',' + (b >> 4);
					var bucket = buckets[key] || (buckets[key] = { n: 0, r: 0, g: 0, b: 0 });
					bucket.n += 1; bucket.r += r; bucket.g += g; bucket.b += b;
				}
				var avg = { r: sum.r / pixels, g: sum.g / pixels, b: sum.b / pixels, a: 1 };
				var best = null;
				Object.keys(buckets).forEach(function (key) {
					var bucket = buckets[key];
					if (!best || bucket.n > best.n) best = bucket;
				});
				var dominant = best
					? { r: best.r / best.n, g: best.g / best.n, b: best.b / best.n, a: 1 }
					: avg;
				resolve({ avg: avg, dominant: dominant, brightness: luminance(avg) });
			} catch (error) {
				resolve(null);
			}
		};
		img.onerror = function () { resolve(null); };
		try {
			img.src = source;
		} catch (error) {
			resolve(null);
		}
	});
}

/** 智能色彩衍生：主色 → 辅助色 + 三档色阶（浅/中/深）。 */
function derivePalette(baseHex) {
	var base = parseColor(baseHex);
	return {
		accent: toHex(base),
		accentSoft: toHex(shiftColor(base, 0.22)),
		accentStrong: toHex(shiftColor(base, -0.18)),
		secondary: toHex(rotateHue(base, 36)),
		tertiary: toHex(rotateHue(base, -28)),
		ink: luminance(base) > 0.45 ? toHex(shiftColor(base, -0.62)) : toHex(shiftColor(base, 0.72)),
	};
}

// ── 主题检测 / 环境 ─────────────────────────────────────────────────────
function isDarkTheme() {
	// 三重判定：宿主三种落点都认，避免「界面是深色、我按浅色算」→ 深底黑字。
	try {
		if (document.body && document.body.hasAttribute('data-ds-dark-theme')) return true;
	} catch (error) { /* 继续 */ }
	try {
		var source = document.documentElement.getAttribute('data-ds-theme-source');
		if (source === 'dark') return true;
		if (source === 'light') return false;
	} catch (error) { /* 继续 */ }
	try {
		var scheme = window.getComputedStyle(document.documentElement).colorScheme || '';
		if (scheme.indexOf('dark') !== -1) return true;
		if (scheme.indexOf('light') !== -1) return false;
	} catch (error) { /* 继续 */ }
	// 宿主还没初始化主题：跟系统走
	try {
		return window.matchMedia('(prefers-color-scheme: dark)').matches;
	} catch (error) {
		return true;
	}
}

function prefersReducedMotion() {
	try {
		return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
	} catch (error) {
		return false;
	}
}

function shouldReduceMotion() {
	var mode = A.cfg && A.cfg.theme ? A.cfg.theme.reducedMotion : 'auto';
	if (mode === 'always') return true;
	if (mode === 'never') return false;
	return prefersReducedMotion();
}

// ── API ─────────────────────────────────────────────────────────────────
function readToken() {
	try {
		return String(window.__DSH_AETHER_TOKEN__ || '');
	} catch (error) {
		return '';
	}
}

function readApiBase() {
	try {
		var value = String(window.__DSH_AETHER_API__ || '');
		if (value) return value.replace(/\/+$/, '');
	} catch (error) { /* ignore */ }
	return '/dsh-aether';
}

function apiFetch(path, options) {
	var request = options || {};
	var headers = Object.assign({}, request.headers || {});
	if (A.token) headers['x-dsh-aether-token'] = A.token;
	var init = {
		method: request.method || 'GET',
		headers: headers,
		credentials: 'same-origin',
	};
	if (request.body !== undefined) init.body = request.body;
	if (request.signal) init.signal = request.signal;
	var url = A.apiBase + path;
	return fetch(url, init).then(function (response) {
		if (!response.ok) {
			var error = new Error('HTTP ' + response.status);
			error.status = response.status;
			throw error;
		}
		// raw: 直接给调用方 Response（媒体 Blob 兜底需要读 headers / blob()）
		if (request.raw === true) return response;
		var type = response.headers.get('content-type') || '';
		return type.indexOf('application/json') !== -1 ? response.json() : response.text();
	});
}

/** token 缺失（页面 index 被缓存/插件热加载）时，向同源 bootstrap 端点换取。 */
function ensureToken() {
	var current = readToken();
	if (current) { A.token = current; return Promise.resolve(current); }
	if (A.token) return Promise.resolve(A.token);
	return fetch(A.apiBase + '/api/bootstrap', { credentials: 'same-origin' })
		.then(function (response) {
			if (!response.ok) throw new Error('bootstrap HTTP ' + response.status);
			return response.json();
		})
		.then(function (payload) {
			if (payload && payload.token) {
				A.token = String(payload.token);
				pushLog('info', '页面令牌已自举');
				return A.token;
			}
			throw new Error('no token in bootstrap');
		})
		.catch(function (error) {
			pushLog('warn', 'token 自举失败', { message: String(error && error.message) });
			return '';
		});
}

/**
 * 媒体 URL（<img>/<video> 用）：优先带短时效媒体令牌 mt，
 * 绝不把页面令牌塞进 query —— 那会进入宿主访问日志、Referer、DevTools、浏览器历史。
 * Host 的 /api/wallpaper 专属放行 mt；页面令牌只在 XHR header 里用。
 */
function mediaUrl(id) {
	if (!id) return '';
	var url = A.apiBase + '/api/wallpaper?id=' + encodeURIComponent(id);
	if (A.mediaToken) return url + '&mt=' + encodeURIComponent(A.mediaToken);
	// 关键：**不要**回落到页面令牌。
	// Host 的 /api/wallpaper 只认 header 里的页面令牌或 query 里的媒体令牌；
	// 把页面令牌塞进 query 在新版 Host 上必然 401，而 <video>/<img> 拿到 401
	// 的 JSON 体后只会报「解码器打不开」——桌面版视频壁纸就是这么坏的。
	// 这里返回不带令牌的 URL（会 401），并打标让媒体令牌到位后重建。
	A.needMediaToken = true;
	return url;
}

/** 媒体令牌有时效，长时间挂着的页面靠这条低频刷新续期。 */
function refreshMediaToken() {
	if (!A.token || !A.host.ok) return Promise.resolve('');
	return apiFetch('/api/state').then(function (payload) {
		if (payload && payload.mediaToken) A.mediaToken = String(payload.mediaToken);
		return A.mediaToken;
	}).catch(function () { return A.mediaToken; });
}

function loadState(retried) {
	return ensureToken().then(function () {
		return apiFetch('/api/state');
	}).catch(function (error) {
		// token 可能来自旧页面：清掉重试一次（会重新 bootstrap）
		if (!retried && error && (error.status === 401 || error.status === 403)) {
			A.token = '';
			return new Promise(function (resolve) { setTimeout(resolve, 1000); })
				.then(function () { return loadState(true); });
		}
		throw error;
	}).then(function (payload) {
		A.host.ok = true;
		A.host.loaded = true;
		A.host.version = payload.version || VERSION;
		A.host.wallpapers = Array.isArray(payload.wallpapers) ? payload.wallpapers : [];
		A.host.diag = payload.diag || null;
		if (payload.mediaToken) {
			var hadNone = !A.mediaToken;
			A.mediaToken = String(payload.mediaToken);
			// 首帧时媒体令牌还没到，壁纸/头像/挂件可能已经用"无令牌 URL"降级过；
			// 令牌到位后重建一次（启动竞态，桌面版尤为明显）。
			if (hadNone && A.needMediaToken) {
				A.needMediaToken = false;
				A.currentWallKey = '';           // 强制重建壁纸层
				try { applyWallpaper('media-token'); } catch (error) { /* ignore */ }
				try { scheduleScans(); } catch (error) { /* ignore */ }
			}
		}
		A.host.remoteWallpaperMode = payload.appearance && payload.appearance.wallpaper ? payload.appearance.wallpaper.mode : null;
		A.defaults = payload.defaultAppearance || null;
		var previousWall = A.cfg && A.cfg.wallpaper ? A.cfg.wallpaper : null;
		A.cfg = mergeConfig(payload.appearance, payload.defaultAppearance);
		// host 配置可能落后于本地刚改的壁纸选择：本地选的是 video/image 而 host 还是 none 时，
		// 保留本地选择并把 host 覆盖回来（否则用户会看到「背景突然变成无」）
		if (previousWall && previousWall.mode && previousWall.mode !== 'none'
			&& (!A.cfg.wallpaper || A.cfg.wallpaper.mode === 'none')) {
			A.cfg.wallpaper = Object.assign({}, A.cfg.wallpaper || {}, {
				mode: previousWall.mode,
				source: previousWall.source,
				id: previousWall.id,
				cssPreset: previousWall.cssPreset,
			});
			pushLog('warn', 'host 配置落后，已保留本地壁纸选择', { mode: previousWall.mode, id: previousWall.id });
		}
		migrateBlurOff(A.cfg);
		// 用 Host 的版本刷新 localStorage 快照，避免下次开机先拿旧快照渲染
		try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(A.cfg)); } catch (error) { /* ignore */ }
		return payload;
	}).catch(function (error) {
		A.host.ok = false;
		pushLog('warn', 'state 读取失败', { message: String(error && error.message) });
		if (!A.cfg && A.defaults) A.cfg = mergeConfig(null, A.defaults);
		throw error;
	});
}

/** 一次性迁移：把旧默认的磨砂值（bg 8 / glass 18）归零——host 端可能缓存着旧配置。 */
function migrateBlurOff(cfg) {
	try {
		if (!cfg || typeof cfg !== 'object') return cfg;
		if (!Array.isArray(cfg.migrations)) cfg.migrations = [];
		var dirty = false;
		// v2-defaults：早期默认值（磨砂/遮罩/透明度）一次性归零，尊重用户后续手动修改
		if (cfg.migrations.indexOf('v2-defaults') === -1) {
			cfg.migrations.push('v2-defaults');
			dirty = true;
			if (cfg.glass) {
				if (cfg.glass.backgroundBlur === 8) cfg.glass.backgroundBlur = 0;
				if (cfg.glass.glassBlur === 18) cfg.glass.glassBlur = 0;
				if (cfg.glass.regions) {
					if (cfg.glass.regions.base === 0.52) cfg.glass.regions.base = 0;
					if (cfg.glass.regions.sidebar === 0.44) cfg.glass.regions.sidebar = 0.55;
					if (cfg.glass.regions.layers === 0.5) cfg.glass.regions.layers = 0.55;
					if (cfg.glass.regions.input === 0.58) cfg.glass.regions.input = 0.55;
				}
				if (cfg.glass.inputFillOpacity === 0.6) cfg.glass.inputFillOpacity = 0.55;
				if (cfg.glass.inputFill && !cfg.glass.inputFills) {
					cfg.glass.inputFills = [cfg.glass.inputFill];
					delete cfg.glass.inputFill;
				}
			}
			// 不要再把 dim 0.32 归零：0.32 现在是默认值（v1.1.0 统一默认值），
			// 这条旧迁移会让每一份全新配置的默认值立刻被抹成 0 —— 踩过。
		}
		// v3-aqua-chrome：外壳磨砂对齐 Aqua（blur 14px / 暗度 50%）
		if (cfg.migrations.indexOf('v3-aqua-chrome') === -1) {
			cfg.migrations.push('v3-aqua-chrome');
			dirty = true;
			if (cfg.glass) {
				if (!cfg.glass.chromeBlur || cfg.glass.chromeBlur === 0) cfg.glass.chromeBlur = 14;
				if (cfg.glass.chromeOpacity === 0.55) cfg.glass.chromeOpacity = 0;
			}
		}
		if (dirty) saveConfig('migrate').catch(function () { /* 迁移失败不致命 */ });
	} catch (error) { /* ignore */ }
	return cfg;
}
// ── 主题包导入校验 ───────────────────────────────────────────────────────
// 主题包是「别人给的文件」。只做 JSON.parse 后直接 merge 等于把任意字段塞进配置：
//  - regionCss.* 是任意 CSS：可 @import 外链回传、可用伪元素遮罩伪造 UI 做钓鱼、
//    可隐藏「恢复默认」按钮；
//  - 字段类型不校验：例如 regions 传字符串会让颜色算法递归/抛错。
// 所以这里做白名单 + 类型 + 长度 + 危险语法四道闸。返回 { ok, value } 或 { ok:false, reason }。
var PACK_TOP_KEYS = ['version', 'enabled', 'modules', 'theme', 'bubble', 'bubbleDecoration', 'avatars',
	'regionCss', 'panel', 'meteor', 'userMd', 'wallpaper', 'glass', 'backgrounds', 'pixel', 'widget', 'fx', 'boot', 'diag'];
var PACK_CSS_MAX = 20000;
var PACK_CSS_BANNED = [
	{ re: /@import/i, why: '@import（外链回源）' },
	{ re: /expression\s*\(/i, why: 'expression()（脚本执行）' },
	{ re: /javascript\s*:/i, why: 'javascript: 协议' },
	{ re: /behavior\s*:/i, why: 'behavior（脚本执行）' },
	{ re: /-moz-binding/i, why: '-moz-binding' },
	{ re: /<\s*script/i, why: '内联 <script>' },
	{ re: /url\s*\(\s*['"]?\s*(?:https?:|\/\/)/i, why: '外链 url()（数据回传）' },
	{ re: /position\s*:\s*fixed[^}]*z-index\s*:\s*[1-9]\d{3,}/i, why: '超高层 fixed 遮罩（伪造 UI）' },
];
var PACK_IMAGE_ID = /^[0-9a-f]{8,64}$/i;

function packReject(reason) {
	return { ok: false, reason: reason };
}

function packClampNumber(value, min, max, fallback) {
	var n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

function packColor(value, fallback) {
	return /^#[0-9a-f]{3,8}$/i.test(String(value || '')) ? String(value) : fallback;
}

/** 逐条清洗 regionCss 的 7 段自定义 CSS。 */
function packSanitizeCss(text) {
	if (text === undefined || text === null) return '';
	var css = String(text);
	if (!css.trim()) return '';
	if (css.length > PACK_CSS_MAX) return { error: 'CSS 过长（>20KB）' };
	for (var i = 0; i < PACK_CSS_BANNED.length; i += 1) {
		if (PACK_CSS_BANNED[i].re.test(css)) return { error: PACK_CSS_BANNED[i].why };
	}
	return css;
}

/**
 * @param {unknown} raw 主题包里的 appearance 字段
 * @returns {{ok:boolean, value?:object, reason?:string}}
 */
function sanitizeThemePack(raw) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return packReject('不是对象');
	var out = {};
	var keys = Object.keys(raw);
	for (var k = 0; k < keys.length; k += 1) {
		if (PACK_TOP_KEYS.indexOf(keys[k]) === -1) continue; // 白名单外的字段直接丢弃
		out[keys[k]] = raw[keys[k]];
	}

	// 自定义 CSS：逐段清洗，任何一段命中危险语法就整体拒绝（宁可报错也不半应用）
	if (out.regionCss !== undefined) {
		if (!out.regionCss || typeof out.regionCss !== 'object') return packReject('regionCss 类型错误');
		var cssKeys = ['global', 'sidebar', 'input', 'bubble', 'topbar', 'titlebar', 'settings'];
		var cleanCss = { enabled: out.regionCss.enabled !== false };
		for (var c = 0; c < cssKeys.length; c += 1) {
			var one = packSanitizeCss(out.regionCss[cssKeys[c]]);
			if (one && typeof one === 'object' && one.error) return packReject('CSS 含 ' + one.error);
			cleanCss[cssKeys[c]] = one;
		}
		out.regionCss = cleanCss;
	}

	// 分区背景图只能引用本机壁纸库里的 id，不能是任意 URL
	if (out.backgrounds !== undefined) {
		if (!out.backgrounds || typeof out.backgrounds !== 'object') return packReject('backgrounds 类型错误');
		var bgKeys = ['sidebar', 'input', 'bubble', 'topbar', 'titlebar', 'settings'];
		var cleanBg = {};
		for (var b = 0; b < bgKeys.length; b += 1) {
			var item = out.backgrounds[bgKeys[b]];
			if (!item || typeof item !== 'object') continue;
			cleanBg[bgKeys[b]] = {
				enabled: item.enabled === true,
				color: packColor(item.color, '#22262f'),
				opacity: packClampNumber(item.opacity, 0, 1, 0),
				image: PACK_IMAGE_ID.test(String(item.image || '')) ? String(item.image) : '',
			};
		}
		out.backgrounds = cleanBg;
	}

	// 头像图片同理
	if (out.avatars !== undefined && out.avatars && typeof out.avatars === 'object') {
		out.avatars = {
			enabled: out.avatars.enabled === true,
			user: String(out.avatars.user || '我').slice(0, 2),
			agent: String(out.avatars.agent || 'AI').slice(0, 2),
			userImage: PACK_IMAGE_ID.test(String(out.avatars.userImage || '')) ? String(out.avatars.userImage) : '',
			agentImage: PACK_IMAGE_ID.test(String(out.avatars.agentImage || '')) ? String(out.avatars.agentImage) : '',
		};
	}
	if (out.bubbleDecoration !== undefined && out.bubbleDecoration && typeof out.bubbleDecoration === 'object') {
		out.bubbleDecoration = {
			enabled: out.bubbleDecoration.enabled === true,
			text: String(out.bubbleDecoration.text || '').slice(0, 4),
			image: PACK_IMAGE_ID.test(String(out.bubbleDecoration.image || '')) ? String(out.bubbleDecoration.image) : '',
			x: packClampNumber(out.bubbleDecoration.x, -40, 120, 0),
			y: packClampNumber(out.bubbleDecoration.y, -40, 60, -2),
		};
	}

	// 数值类字段统一夹紧，避免 NaN/Infinity 进颜色算法导致递归
	if (out.theme && typeof out.theme === 'object') {
		out.theme = Object.assign({}, out.theme, {
			accent: packColor(out.theme.accent, '#7aa2ff'),
			secondary: packColor(out.theme.secondary, '#9d7cff'),
			contrastTarget: packClampNumber(out.theme.contrastTarget, 3, 21, 7),
			transitionMs: packClampNumber(out.theme.transitionMs, 0, 2000, 420),
			fontSize: packClampNumber(out.theme.fontSize, 0, 24, 0),
			fontFamily: String(out.theme.fontFamily || '').slice(0, 80),
			mixMode: ['normal', 'multiply', 'screen', 'overlay', 'soft-light', 'hard-light', 'color-burn'].indexOf(out.theme.mixMode) === -1 ? 'normal' : out.theme.mixMode,
		});
	}
	if (out.glass && typeof out.glass === 'object') {
		var glass = Object.assign({}, out.glass);
		['glassBlur', 'backgroundBlur'].forEach(function (key) { if (glass[key] !== undefined) glass[key] = packClampNumber(glass[key], 0, 64, 0); });
		if (glass.saturation !== undefined) glass.saturation = packClampNumber(glass.saturation, 0.2, 2.5, 1.15);
		if (glass.border !== undefined) glass.border = packClampNumber(glass.border, 0.02, 0.6, 0.14);
		if (glass.chromeOpacity !== undefined) glass.chromeOpacity = packClampNumber(glass.chromeOpacity, 0, 1, 0);
		if (glass.chromeBlur !== undefined) glass.chromeBlur = packClampNumber(glass.chromeBlur, 0, 40, 14);
		if (glass.regions && typeof glass.regions === 'object') {
			var regionsOut = {};
			['base', 'sidebar', 'layers', 'menu', 'input', 'bubble'].forEach(function (key) {
				regionsOut[key] = packClampNumber(glass.regions[key], 0, 1, 0.5);
			});
			glass.regions = regionsOut;
		}
		if (glass.inputFills !== undefined) {
			var seenFill = {};
			glass.inputFills = (Array.isArray(glass.inputFills) ? glass.inputFills : [glass.inputFills])
				.filter(function (fill) {
					if (['frosted', 'solid', 'tint', 'none'].indexOf(fill) === -1 || seenFill[fill]) return false;
					seenFill[fill] = true;
					return true;
				});
			if (!glass.inputFills.length) glass.inputFills = ['frosted'];
		}
		delete glass.backgrounds; // 旧位置，一律以顶层 backgrounds 为准
		out.glass = glass;
	}
	if (out.wallpaper && typeof out.wallpaper === 'object') {
		var wall = Object.assign({}, out.wallpaper);
		wall.dim = packClampNumber(wall.dim, 0, 1, 0.32);
		wall.blur = packClampNumber(wall.blur, 0, 40, 0);
		if (wall.mode !== undefined && ['none', 'image', 'video', 'css', 'rotate'].indexOf(wall.mode) === -1) wall.mode = 'none';
		out.wallpaper = wall;
	}
	if (out.pixel && typeof out.pixel === 'object') {
		out.pixel = Object.assign({}, out.pixel, {
			nineSlice: packClampNumber(out.pixel.nineSlice, 0, 48, 12),
			scanline: packClampNumber(out.pixel.scanline, 0, 0.4, 0.08),
			crt: out.pixel.crt === true,
		});
	}
	return { ok: true, value: out };
}

function mergeConfig(saved, defaults) {
	// 始终以「客户端自带默认值」为基线：host 的 defaultAppearance 可能是旧版本
	// （没有后来新增的字段，例如 backgrounds），只把它当作覆盖层。
	var out = JSON.parse(JSON.stringify(defaultConfigFallback()));
	function mergeInto(target, source) {
		if (!source || typeof source !== 'object') return;
		Object.keys(source).forEach(function (key) {
			var value = source[key];
			if (value && typeof value === 'object' && !Array.isArray(value)
				&& target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
				target[key] = Object.assign({}, target[key], value);
			} else if (value !== undefined) {
				target[key] = value;
			}
		});
	}
	mergeInto(out, defaults);
	mergeInto(out, saved);
	// 兼容旧配置：glass.inputFill 单值 → inputFills 数组
	if (out.glass) {
		if (out.glass.inputFill) {
			if (!Array.isArray(out.glass.inputFills) || !out.glass.inputFills.length) out.glass.inputFills = [out.glass.inputFill];
			delete out.glass.inputFill;
		}
		if (typeof out.glass.inputFills === 'string') out.glass.inputFills = [out.glass.inputFills];
		if (!Array.isArray(out.glass.inputFills) || !out.glass.inputFills.length) out.glass.inputFills = ['frosted'];
	}
	// 分区背景：唯一位置是顶层 cfg.backgrounds。
	// 旧版本把它写在 glass.backgrounds 下，这里做一次就地迁移（保存即定型）。
	if (out.glass && out.glass.backgrounds && typeof out.glass.backgrounds === 'object') {
		out.backgrounds = Object.assign({}, out.glass.backgrounds, out.backgrounds || {});
		delete out.glass.backgrounds;
	}
	if (!out.backgrounds || typeof out.backgrounds !== 'object') {
		out.backgrounds = JSON.parse(JSON.stringify(defaultConfigFallback().backgrounds));
	}
	return out;
}
function defaultConfigFallback() {
	return {
		version: 1,
		enabled: true,
		// 注意：boot（开屏）与 widget（余额挂件）已拆成独立插件
		// （dsh-boot-splash-pro / dsh-cost-meter），这里不再保留它们的开关。
		modules: {
			theme: { enabled: true }, wallpaper: { enabled: true }, glass: { enabled: true },
			pixel: { enabled: false }, diag: { enabled: true },
			inputGlow: { enabled: true }, fx: { enabled: true },
		},
		theme: {
			palette: 'auto', accent: '#7aa2ff', secondary: '#9d7cff', deriveFromWallpaper: true,
			contrastTarget: 7, mixMode: 'multiply', transitionMs: 420, reducedMotion: 'auto',
			strongColor: '#ffe6a3', fontFamily: '', fontSize: 0,
		},
		bubble: { official: true, color: '#dbe7ff', opacity: 0.62 },
		bubbleDecoration: { enabled: false, text: '🎀', image: '', x: 0, y: -2 },
		avatars: { enabled: false, user: '我', agent: 'AI', userImage: '', agentImage: '' },
		// 自定义 CSS：global 为全局注入；六个区域各自一段（便于按区域调样式）
		regionCss: { enabled: false, global: '', sidebar: '', input: '', bubble: '', topbar: '', titlebar: '', settings: '' },
		panel: { scale: 1.15 },
		meteor: { enabled: false, density: 1, hue: 222, maxDist: 160 },
		userMd: { enabled: true },
		wallpaper: {
			mode: 'none', source: 'preset', id: '', cssPreset: 'aurora', fit: 'cover',
			dim: 0.32, blur: 0,
			rotation: { enabled: false, intervalMin: 30, timeOfDay: [6, 18], categories: [] },
		},
		glass: {
			glassBlur: 0, backgroundBlur: 0, saturation: 1.15, border: 0.14,
			regions: { base: 0, sidebar: 0.55, layers: 0.55, menu: 0.74, input: 0.55, bubble: 0.5 },
			inputFills: ['frosted'], inputFillOpacity: 0.55,
			// chromeOpacity = 0 表示「跟随明暗自动」（深色 0.5 / 浅色 0.42，与 Aqua 同值）
			chromeOpacity: 0, chromeBlur: 14,
		},
		// 分区背景：每个区域可单独设颜色与不透明度；enabled=false 时跟随外壳统一色（chrome-fill）。
		// 位置只能在顶层 —— 旧配置把它放在 glass 下，与客户端/面板读的 cfg.backgrounds 不是同一处，
		// 靠"恰好被 mergeConfig 兜底"活着；现在由 mergeConfig 统一迁移到顶层。
		backgrounds: {
			sidebar: { enabled: false, image: '', color: '#22262f', opacity: 0 },
			input: { enabled: false, image: '', color: '#22262f', opacity: 0 },
			bubble: { enabled: false, image: '', color: '#dbe7ff', opacity: 0 },
			topbar: { enabled: false, image: '', color: '#22262f', opacity: 0 },
			titlebar: { enabled: false, image: '', color: '#1b1f27', opacity: 0.6 },
			settings: { enabled: false, image: '', color: '#22262f', opacity: 0.6 },
		},
		pixel: { theme: 'cabin', nineSlice: 12, crt: false, scanline: 0.08 },
		fx: { density: 60, fishCount: 3, whale: true, glow: true, press: true },
		diag: { showOverlay: false, canaryStrikes: 40 },
	};
}

function saveConfig(reason) {
	if (!A.cfg) return Promise.reject(new Error('no config'));
	// 本次会话还没成功从 Host 读过状态 → A.cfg 可能只是 localStorage 里的旧快照。
	// 这时把整包 PUT 回去，会把过期的 wallpaper（例如旧的 css/paper）覆盖掉 Host 上
	// 用户真正在用的配置。宁可这次保存失败（界面会提示「保存失败」）。
	if (!A.host.loaded) {
		pushLog('warn', '尚未从 Host 读取到状态，跳过本次保存', { reason: reason || 'save' });
		return Promise.reject(new Error('state not loaded from host yet'));
	}
	return apiFetch('/api/config', {
		method: 'PUT',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ appearance: A.cfg }),
	}).then(function (result) {
		A.lastSavedAt = Date.now();
		A.lastSavedOk = true;
		pushLog('info', '配置已保存', { reason: reason || 'save' });
		try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(A.cfg)); } catch (error) { /* 端口变了 localStorage 不可用也没关系 */ }
		return result;
	}).catch(function (error) {
		A.lastSavedAt = Date.now();
		A.lastSavedOk = false;
		// Host 挂了也要能用：localStorage 兜底（同端口内刷新不丢）
		try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(A.cfg)); } catch (ignored) { /* ignore */ }
		pushLog('warn', '配置保存失败（已写 localStorage 兜底）', { message: String(error && error.message) });
		throw error;
	});
}

/**
 * 统一落盘入口：600ms 防抖 + 一次飞行中只发最后一个。
 * 面板与设置页都必须走它 —— 旧设置页每次改动直接 saveConfig()，
 * 拖一次滑杆 = 30 次全量备份 + 30 次目录扫描（SSD 抖动）。
 */
var SAVE_BUS = { timer: null, inflight: null, pending: false, reason: 'save', listeners: [] };

function onSaveState(fn) {
	if (typeof fn === 'function' && SAVE_BUS.listeners.indexOf(fn) === -1) SAVE_BUS.listeners.push(fn);
	return function () {
		var index = SAVE_BUS.listeners.indexOf(fn);
		if (index !== -1) SAVE_BUS.listeners.splice(index, 1);
	};
}

function emitSaveState(state, detail) {
	for (var i = 0; i < SAVE_BUS.listeners.length; i += 1) {
		try { SAVE_BUS.listeners[i](state, detail); } catch (error) { /* ignore */ }
	}
}

function scheduleSave(reason) {
	if (SAVE_BUS.timer) clearTimeout(SAVE_BUS.timer);
	SAVE_BUS.timer = setTimeout(flushSave, 600);
	SAVE_BUS.reason = reason || 'save';
}

function flushSave() {
	SAVE_BUS.timer = null;
	if (SAVE_BUS.inflight) { SAVE_BUS.pending = true; return; }
	SAVE_BUS.inflight = saveConfig(SAVE_BUS.reason).then(function () {
		emitSaveState('saved');
	}).catch(function () {
		emitSaveState('error');
	}).then(function () {
		SAVE_BUS.inflight = null;
		if (SAVE_BUS.pending) { SAVE_BUS.pending = false; flushSave(); }
	});
	return SAVE_BUS.inflight;
}

function resetConfig() {
	return apiFetch('/api/reset', { method: 'POST' }).then(function (payload) {
		A.cfg = mergeConfig(payload.appearance, payload.defaultAppearance || A.defaults);
		try { window.localStorage.removeItem(STORAGE_KEY); } catch (error) { /* ignore */ }
		applyAppearance('reset');
		return payload;
	});
}

function loadLocalCache() {
	try {
		var raw = window.localStorage.getItem(STORAGE_KEY);
		if (!raw) return null;
		return JSON.parse(raw);
	} catch (error) {
		return null;
	}
}

// ── 舞台层（隔离节点，不改宿主结构） ────────────────────────────────────
/** 遮罩层选择器（设置对话框/图片查看的黑底）：直接删元素而不是改颜色。 */
var MASK_SELECTOR = '[class*="_mask"], [class*="-mask"], [class*="_Mask"], [class*="_scrim"], [class*="_backdrop"]';

function isMaskNode(node) {
	try {
		if (!node || node.nodeType !== 1) return false;
		if (node.id && node.id.indexOf('dsh-aether-') === 0) return false;
		if (node.closest && node.closest('.aeth-root')) return false;
		return node.matches(MASK_SELECTOR);
	} catch (error) {
		return false;
	}
}

/** 立即移除屏幕上已有的遮罩层。 */
function removeMaskLayers() {
	// 绝不 remove() 这些节点：遮罩层由宿主 React 渲染，外部删除会让它持有的 DOM 引用
	// 失效 —— 表现就是「图片放大查看瞬闪后消失」，紧接着切换会话抛错卡死。
	// 这里只打标记，由 CSS 把背景清成透明。
	var marked = 0;
	try {
		var nodes = document.querySelectorAll(MASK_SELECTOR);
		for (var i = 0; i < nodes.length; i += 1) {
			var node = nodes[i];
			if (!isMaskNode(node)) continue;
			if (node.getAttribute('data-aether-mask-clear') === '1') continue;
			try { node.setAttribute('data-aether-mask-clear', '1'); marked += 1; } catch (error) { /* ignore */ }
		}
	} catch (error) { /* ignore */ }
	if (marked > 0) pushLog('info', '遮罩层已设为透明', { count: marked });
	return marked;
}

/** 关闭主题时移除标记，恢复宿主原始遮罩。 */
function clearMaskMarks() {
	try {
		document.querySelectorAll('[data-aether-mask-clear]').forEach(function (node) {
			try { node.removeAttribute('data-aether-mask-clear'); } catch (error) { /* ignore */ }
		});
	} catch (error) { /* ignore */ }
}

/** 持续清理：对话/设置页打开时会重新插入遮罩。 */
function watchMaskLayers() {
	try {
		if (A.maskObserver) return;
		A.maskObserver = true;
		watchDom(removeMaskLayers);
	} catch (error) { /* ignore */ }
}

/**
 * 标记「顶栏（对话名称栏 / 标签栏）」容器。
 *
 * 用户语义：这块是"对话名称 + 标签"那一行/一组，属于「顶栏」区域，
 * 应该吃 --aether-topbar-bg / --aether-topbar-img。
 *
 * 旧实现要求父级"不能含 nav、不能含 headerActions"，而实际结构里标签行本身就
 * 在 nav 里/旁边，导致 marked 恒为 0 —— 标记从来没打上，背景自然也不显示。
 * 现在改成：从 [data-conversation-tabs] 往上最多 3 层，取"仍然只是页头"的
 * 那个最高祖先（高度 ≤ 220、左边不在最左侧），并把它标出来。
 */
function tagTopbar() {
	var marked = 0;
	try {
		var tabs = document.querySelector('[data-conversation-tabs]');
		if (!tabs) return 0;
		var best = tabs;
		var node = tabs;
		for (var i = 0; i < 3; i += 1) {
			var parent = node.parentElement;
			if (!parent) break;
			if (parent.hasAttribute('data-aether-frame')) break;
			if (parent.id === 'root') break;
			var rect = parent.getBoundingClientRect();
			// 只在"页头"范围内继续往上：太高（整个内容列）就停
			if (rect.height > 220 || rect.top > 160) break;
			best = parent;
			node = parent;
		}
		// 清理旧标记，避免换页面后残留
		document.querySelectorAll('[data-aether-topbar]').forEach(function (old) {
			if (old !== best) { try { old.removeAttribute('data-aether-topbar'); } catch (error) { /* ignore */ } }
		});
		if (best.getAttribute('data-aether-topbar') !== '1') best.setAttribute('data-aether-topbar', '1');
		marked = 1;
		A.topbarDiag = {
			cls: String(best.className || '').slice(0, 60),
			rect: (function () {
				var r = best.getBoundingClientRect();
				return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
			})(),
		};
	} catch (error) { /* ignore */ }
	return marked;
}

function clearTopbarMark() {
	try {
		document.querySelectorAll('[data-aether-topbar]').forEach(function (node) {
			node.removeAttribute('data-aether-topbar');
		});
	} catch (error) { /* ignore */ }
}

// ── 共享 DOM 观察总线 ────────────────────────────────────────────────
// 之前 usermd / 气泡挂件 / 头像 / 遮罩各挂一个 MutationObserver，且全部监听
// body 的 childList+subtree：一次 DOM 变化要跑 4 份回调，面板滚动时开销明显。
// 这里收成一个观察者 + 订阅列表 + 250ms 合并窗口。
var DOM_WATCH = { observer: null, subs: [], timer: null };

function watchDom(fn) {
	try {
		if (typeof fn !== 'function') return;
		if (DOM_WATCH.subs.indexOf(fn) === -1) DOM_WATCH.subs.push(fn);
		if (DOM_WATCH.observer) return;
		DOM_WATCH.observer = new MutationObserver(function () {
			if (DOM_WATCH.timer) return;
			DOM_WATCH.timer = setTimeout(DOM_WATCH_FLUSH, 250);
		});
		DOM_WATCH.observer.observe(document.body, { childList: true, subtree: true });
	} catch (error) { /* ignore */ }
}

function DOM_WATCH_FLUSH() {
	DOM_WATCH.timer = null;
	for (var i = 0; i < DOM_WATCH.subs.length; i += 1) {
		try { DOM_WATCH.subs[i](); } catch (error) { /* ignore */ }
	}
}

function unwatchDom(fn) {
	try {
		var index = DOM_WATCH.subs.indexOf(fn);
		if (index !== -1) DOM_WATCH.subs.splice(index, 1);
		if (DOM_WATCH.subs.length) return;
		if (DOM_WATCH.observer) DOM_WATCH.observer.disconnect();
		DOM_WATCH.observer = null;
		if (DOM_WATCH.timer) { clearTimeout(DOM_WATCH.timer); DOM_WATCH.timer = null; }
	} catch (error) { /* ignore */ }
}

/** 低频轮询总线：把多个 1~5s 的检查合并到一个 tick，减少唤醒次数。 */
var IDLE_TICK = { timer: null, entries: [] };

function idleEvery(seconds, fn) {
	try {
		// 去重：同一函数重复注册会让热重载后 entries 越堆越多（内存泄漏 + 空转）
		for (var d = 0; d < IDLE_TICK.entries.length; d += 1) {
			if (IDLE_TICK.entries[d].fn === fn) { IDLE_TICK.entries[d].every = Math.max(1, seconds); return; }
		}
		IDLE_TICK.entries.push({ every: Math.max(1, seconds), last: 0, fn: fn });
		if (IDLE_TICK.timer) return;
		IDLE_TICK.timer = setInterval(function () {
			var now = Date.now();
			for (var i = 0; i < IDLE_TICK.entries.length; i += 1) {
				var entry = IDLE_TICK.entries[i];
				if (now - entry.last < entry.every * 1000) continue;
				entry.last = now;
				try { entry.fn(); } catch (error) { /* ignore */ }
			}
		}, 1000);
	} catch (error) { /* ignore */ }
}

function idleStop() {
	try { if (IDLE_TICK.timer) clearInterval(IDLE_TICK.timer); } catch (error) { /* ignore */ }
	IDLE_TICK.timer = null;
	IDLE_TICK.entries = [];
}

/**
 * 扫描总线：气泡挂件 / 头像这两类"全文档 querySelectorAll"只在
 * ① 配置变更 ② DOM 变更（watchDom 已 250ms 合并）时跑，且自身再合并 250ms。
 * 绝不放进 applyAppearanceNow —— 那是滑杆每帧都会走的路径。
 */
var SCAN_BUS = { timer: null, running: false };

/**
 * 全屏磨砂保险丝：frame 一旦接近整窗面积就撤掉 data-chrome-blur。
 * 只在扫描总线上跑（250ms 合并），不进 applyAppearance 热路径。
 */
/**
 * 侧栏磨砂垫层：插在侧栏列内部、作为第一个子元素。
 * 因为它是按钮的**兄弟**而不是祖先，所以 backdrop-filter 创建的包含块
 * 不会影响侧栏里那个 position:fixed 的收起/展开按钮。
 */
function syncSidebarFrost(enabled) {
	try {
		var col = document.querySelector('[class*="sidebarCol"]');
		var existing = document.querySelector('.aether-frost');
		if (!enabled || !col) {
			if (existing) { try { existing.remove(); } catch (error) { /* ignore */ } }
			return;
		}
		if (existing && existing.parentElement === col) return;
		if (existing) { try { existing.remove(); } catch (error) { /* ignore */ } }
		var frost = document.createElement('div');
		frost.className = 'aether-frost';
		frost.setAttribute('aria-hidden', 'true');
		col.insertBefore(frost, col.firstChild);
	} catch (error) { /* ignore */ }
}

function guardFrameBlur() {
	try {
		if (!document.documentElement.hasAttribute('data-chrome-blur')) return;
		var frame = document.querySelector('[data-aether-frame]');
		if (!frame) return;
		var rect = frame.getBoundingClientRect();
		var viewArea = window.innerWidth * window.innerHeight;
		if (viewArea <= 0) return;
		var coverage = (rect.width * rect.height) / viewArea;
		A.frameCoverage = Math.round(coverage * 1000) / 1000;
		var style = window.getComputedStyle(frame);
		var hasBlur = (style.backdropFilter && style.backdropFilter !== 'none')
			|| (style.webkitBackdropFilter && style.webkitBackdropFilter !== 'none');
		if (coverage > 0.6 && hasBlur) {
			A.chromeBlurBanned = true;           // 本次会话内不再启用，避免和 applyAppearance 反复拉锯
			document.documentElement.removeAttribute('data-chrome-blur');
			pushLog('warn', '检测到全屏 backdrop-filter，已自动撤掉外壳磨砂', { coverage: A.frameCoverage });
		}
	} catch (error) { /* ignore */ }
}

function scheduleScans() {
	try {
		if (SCAN_BUS.timer) return;
		SCAN_BUS.timer = setTimeout(function () {
			SCAN_BUS.timer = null;
			if (!A.ready) return;
			if (SCAN_BUS.running) return;
			SCAN_BUS.running = true;
			// 安全阀：backdrop-filter 挂在 [data-aether-frame] 上，本轮实测该元素是 0×0
			// （所以现在没有任何全屏 blur 成本）。但如果哪天 DOM 结构变了、它变成整窗元素，
			// 就会立刻变成"每帧全屏 14px 模糊"——性能报告里最大的那个坑。
			// 这里每次扫描量一次面积占比，超过 60% 就自动撤掉磨砂属性，宁可少一层观感。
			try { guardFrameBlur(); } catch (error) { /* ignore */ }
			if (A.cfg && A.cfg.enabled !== false && !A.canary.disabled) {
				// 外壳标记：AppFrame（顶栏 ::before 的宿主）与顶栏行。
				// 这两个函数以前定义了却从未被调用 —— 结果顶栏背景图/底色规则
				// 因为没有宿主元素而完全不生效（"顶栏背景图不显示"的根因）。
				try { tagAppFrame(); } catch (error) { /* ignore */ }
				try { tagTopbar(); } catch (error) { /* ignore */ }
			}
			try { scanBubbleDeco(); } catch (error) { /* ignore */ }
			try { scanAvatars(); } catch (error) { /* ignore */ }
			SCAN_BUS.running = false;
		}, 250);
	} catch (error) { /* ignore */ }
}

function scanStop() {
	try { if (SCAN_BUS.timer) clearTimeout(SCAN_BUS.timer); } catch (error) { /* ignore */ }
	SCAN_BUS.timer = null;
	SCAN_BUS.running = false;
}

function ensureStage() {
	if (A.stageEl && document.body.contains(A.stageEl)) return A.stageEl;
	var stage = document.createElement('div');
	stage.id = 'dsh-aether-stage';
	stage.setAttribute('aria-hidden', 'true');
	stage.setAttribute('data-dsh-aether', 'stage');
	// z-index:-1：画在 body 背景之上、普通流内容之下；pointer-events:none 保证不吃点击
	stage.style.cssText = 'position:fixed;inset:0;z-index:-1;pointer-events:none;overflow:hidden;background:transparent;';
	try {
		document.body.insertBefore(stage, document.body.firstChild);
	} catch (error) {
		document.body.appendChild(stage);
	}
	A.stageEl = stage;
	return stage;
}

function removeStage() {
	if (A.stageEl) {
		try { A.stageEl.remove(); } catch (error) { /* ignore */ }
		A.stageEl = null;
	}
	A.layerEls = [];
	if (A.scanEl) {
		try { A.scanEl.remove(); } catch (error) { /* ignore */ }
		A.scanEl = null;
	}
}

// ── 样式注入（只注入一次，之后只改变量） ────────────────────────────────
function buildStyleText() {
	return [
		// 宿主透明化：只改背景相关，不碰布局/尺寸/定位
		'html[data-dsh-aether] { background: #0b0d12; }',
		'html[data-dsh-aether] body { background: transparent !important; }',
		'html[data-dsh-aether] #root { background: transparent !important; }',
				'html[data-dsh-aether] #root > div { isolation: isolate; }',
		// 变量桥：把 js 计算的 --aether-* 映射到宿主 --dsw-* 语义变量
		'html[data-dsh-aether] body {',
		'  --dsw-alias-bg-base: var(--aether-bg-base) !important;',
		'  --dsw-alias-bg-layer-1: var(--aether-bg-layer-1) !important;',
		'  --dsw-alias-bg-layer-2: var(--aether-bg-layer-2) !important;',
		'  --dsw-alias-bg-layer-3: var(--aether-bg-layer-3) !important;',
		'  --dsw-alias-bg-overlay: var(--aether-bg-overlay) !important;',
		'  --dsw-alias-bg-module-platform: var(--aether-bg-module) !important;',
		'  --dsw-alias-bg-multi-select: var(--aether-bg-module) !important;',
		'',
		'  --dsw-specific-menu: var(--aether-menu-fill) !important;',
		'  --dsw-specific-input-major: var(--aether-input-fill) !important;',
		'  --dsw-specific-selector: var(--aether-input-fill) !important;',
		'',
		'  --dsw-alias-markdown-code-block: var(--aether-code-bg) !important;',
		'  --dsw-alias-markdown-code-block-banner: var(--aether-code-banner) !important;',
		'  --dsw-alias-markdown-inline-code: var(--aether-inline-code) !important;',
		'  --dsw-alias-label-primary: var(--aether-label-primary, #e8eaed) !important;',
		'  --dsw-alias-label-secondary: var(--aether-label-secondary, #c3c7ce) !important;',
		'  --dsw-alias-label-tertiary: var(--aether-label-tertiary, #aeb3bc) !important;',
		'  --dsw-alias-label-caption: var(--aether-label-caption, #9aa0aa) !important;',
		'  --dsw-alias-label-dimmed: var(--aether-label-dimmed, #7d838d) !important;',
		'  --dsw-alias-border-l1: var(--aether-border-l1) !important;',
		'  --dsw-alias-border-l2: var(--aether-border-l2) !important;',
		'  --dsw-alias-border-l3: var(--aether-border-l3) !important;',
		'  --dsw-alias-border-l4: var(--aether-border-l4) !important;',
		'  --dsw-alias-brand-primary: var(--aether-accent) !important;',
		'  --dsw-alias-button-primary-fill: var(--aether-brand-blue) !important;',
		'  --dsw-alias-button-primary-hover: var(--aether-brand-blue-hover) !important;',
		'  --dsw-alias-link: var(--aether-brand-blue) !important;',
		'  --dsw-specific-sidebar-nav-item-active-accent: var(--aether-brand-blue) !important;',
		'  --dsw-focus-ring-color: var(--aether-brand-blue) !important;',
		'  --dsw-alias-state-business-primary: var(--aether-brand-blue) !important;',
		'  --dsw-alias-state-business-secondary: var(--aether-brand-blue) !important;',
		'}',
		// 设置页 / 图片放大查看的灰底来自宿主遮罩变量，统一透明（透出壁纸）。
		// 这些必须在同一条规则内声明：另起一条 body{} 会被 CSS Nesting 当成后代规则而永不匹配。
		'html[data-dsh-aether] body {',
		'  --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0) !important;',
		'  --dsw-alias-bg-mask-2: rgba(0, 0, 0, 0) !important;',
		'  --dsw-alias-bg-mask-3: rgba(0, 0, 0, 0) !important;',
		'  --dsw-alias-bg-mask-photo: rgba(0, 0, 0, 0) !important;',
		'  --dsw-alias-bg-mask-drop: rgba(255, 255, 255, 0) !important;',
		'}',
		// 用户气泡：默认官方样式；只有 data-aether-bubble="custom" 时才接管。
		// --aether-bubble-bg（分区"气泡"背景）优先，其次 --aether-bubble-fill（气泡模块自定色）。
		'html[data-dsh-aether][data-aether-bubble="custom"] body {',
		'  --dsw-specific-bubble: var(--aether-bubble-bg, var(--aether-bubble-fill)) !important;',
		'  --dsw-specific-bubble-highlight: var(--aether-bubble-highlight) !important;',
		'}',
		// 浅色分支兜底：变量缺失时也不出现「白底白字」
		'html[data-dsh-aether] body:not([data-ds-dark-theme]) {',
		'  --dsw-alias-label-primary: var(--aether-label-primary, #1a1c22) !important;',
		'  --dsw-alias-label-secondary: var(--aether-label-secondary, #3b3f47) !important;',
		'  --dsw-alias-label-tertiary: var(--aether-label-tertiary, #4d525b) !important;',
		'  --dsw-alias-label-caption: var(--aether-label-caption, #5d636d) !important;',
		'}',
		// 面板玻璃：只对有明确语义的容器做 backdrop-filter（不改结构/位置）
		'html[data-dsh-aether][data-glass-blur="on"] [role="dialog"],',
		'html[data-dsh-aether][data-glass-blur="on"] [role="menu"] {',
		'  backdrop-filter: blur(var(--aether-glass-blur, 0px)) saturate(var(--aether-saturation, 1.15));',
		'}',
		// 三处外壳统一磨砂：顶栏 frame / 输入框卡片，同一 blur 值（Aqua 默认 14px）。
		// 只在显式打开磨砂（chromeBlur > 0）时才写 backdrop-filter。
		// 严禁给 [class*="sidebarCol"] 加 backdrop-filter / transform / filter：
		// 三者都会创建包含块，把侧栏里 position:fixed 的「收起/展开」按钮从视口坐标
		// 改挂到侧栏坐标，按钮就"掉进"侧栏里了（它应当待在「应用/编辑」那条顶栏）。
		// 外壳磨砂：
		//   · 输入框卡片直接加（面积小）
		//   · 侧栏**不能**加在 [class*=sidebarCol] 上 —— 那会创建包含块，
		//     把侧栏里 position:fixed 的收起/展开按钮拽进侧栏坐标系。
		//     改成在侧栏内部插一个 .aether-frost 垫层，自己带 backdrop-filter。
		//   · AppFrame 明确不加：它是全屏的，14px 全屏模糊代价极高（性能报告 P0）。
		'html[data-dsh-aether][data-chrome-blur="on"] [data-aether-input-host] {',
		'  backdrop-filter: blur(var(--aether-chrome-blur, 14px)) saturate(1.4) !important;',
		'}',
		// isolation:isolate 给侧栏建一个独立的 stacking context（**不**创建包含块），
		// 垫层就能用 z-index:-1 稳稳待在"侧栏背景之上、内容之下"，
		// 否则定位元素会画在未定位的正文之上，文字跟着被模糊（实测踩到）。
		'html[data-dsh-aether] [class*="sidebarCol"] { position: relative; isolation: isolate; }',
		'html[data-dsh-aether] .aether-frost {',
		'  position: absolute; inset: 0; z-index: -1; pointer-events: none;',
		'  backdrop-filter: blur(var(--aether-chrome-blur, 14px)) saturate(1.4);',
		'}',
		// ── 分区背景（每块可单独覆盖；未启用时回落到外壳统一色 chrome-fill） ──
		// 每个分区只允许【一条】声明。同特异性后写的会无条件吞掉前面的自定义变量，
		// 这正是"分区背景能调但无效"的根因，别再往下追加同名规则。
		'html[data-dsh-aether] body {',
		'  --dsw-specific-sidebar-fill: var(--aether-sidebar-bg, var(--aether-chrome-fill)) !important;',
		'  --dsw-specific-sidebar-glass-fill: var(--aether-sidebar-bg, var(--aether-chrome-fill)) !important;',
		'}',
		// 侧栏背景图：铺在底色之上
		'html[data-dsh-aether] [class*="sidebarCol"] {',
		'  background-image: var(--aether-sidebar-img, none) !important;',
		'  background-size: 100% 100%; background-position: center; background-repeat: no-repeat;',
		'}',
		// 「应用/编辑」顶栏 ::before：底色 + 额外暗化 + 背景图，一条规则写全（别再另起同名规则）
		// 顶栏条：AppFrame 的 ::before 只覆盖顶部一条（高度由 JS 量出的 --aether-titlebar-h）。
		// 以前没有定位，::before 会变成 grid 容器的匿名 grid item，压根不是"覆盖层"；
		// 而一旦 AppFrame 被正确标记成全屏元素，铺满又会把整窗染一层色。
		'html[data-dsh-aether] [data-aether-frame] { position: relative; }',
		'html[data-windows-titlebar][data-dsh-aether] [data-aether-frame]::before {',
		'  content: ""; position: absolute; top: 0; left: 0; right: 0;',
		'  height: var(--aether-titlebar-h, 40px);',
		'  pointer-events: none; z-index: 0;',
		// 只吃「标题栏（应用/编辑）」这一区的变量。以前把 topbar 区的变量也兜进来，
		// 导致用户给「顶栏（标签栏）」设的图跑到了 Windows 标题栏条上。
		'  background-color: var(--aether-titlebar-bg, var(--aether-chrome-fill)) !important;',
		// 压暗量 = titlebar-extra（原有）+ region-img-dim（背景图可读性补偿）
		'  background-image: linear-gradient(rgba(0, 0, 0, calc(var(--aether-titlebar-extra, .08) + var(--aether-region-img-dim, 0))), rgba(0, 0, 0, calc(var(--aether-titlebar-extra, .08) + var(--aether-region-img-dim, 0)))), var(--aether-titlebar-img, none) !important;',
		'  background-size: 100% 100%; background-position: center; background-repeat: no-repeat;',
		'}',
		// 输入框卡片：底色 + 背景图（一条规则）
		'html[data-dsh-aether] [data-aether-input-host] {',
		'  background-color: var(--aether-input-bg, var(--aether-chrome-fill)) !important;',
		'  background-image: var(--aether-input-img, none) !important;',
		'  background-size: 100% 100%; background-position: center; background-repeat: no-repeat;',
		'}',
		// 设置面板：底色 + 背景图（一条规则）
		'html[data-dsh-aether] [data-global-panel] {',
		'  background-color: var(--aether-settings-bg, transparent) !important;',
		'  background-image: var(--aether-settings-img, none) !important;',
		'  background-size: 100% 100%; background-position: center; background-repeat: no-repeat;',
		'}',
		// 用户气泡底色：只在 data-aether-bubble="custom"（官方样式被显式关掉）时接管，
		// 否则必须让宿主主题自己决定，否则深色主题会被钉成浅蓝底 + 浅字（对比度约 1.3:1）。
		'html[data-dsh-aether] body {',
		'  --dsw-specific-bubble-image: var(--aether-bubble-img, none);',
		'}',
		// 会话头/标签行不再应用顶栏背景（顶栏背景只上「应用/编辑」条）
		// 标题栏（对话标题 + 标签页）= 「标题栏」这一区，只贴在**整块 header** 上。
		//
		// 踩过的坑：
		//  ① 原来这里写 background-image:none，等于把用户设的标题栏背景图强行清掉；
		//  ② 后来改成同时贴 [data-conversation-tabs] 和 [data-aether-topbar]，
		//     而标签行本身带着自己的 #22262F80 底色 → 一张图被画两遍、色也叠两层。
		// 现在：图/色只给 header，标签行自身背景在这区启用时清空。
		'html[data-dsh-aether] [data-aether-topbar] {',
		'  background-color: var(--aether-topbar-bg, transparent) !important;',
		'  background-image: linear-gradient(rgba(0, 0, 0, var(--aether-region-img-dim, 0)), rgba(0, 0, 0, var(--aether-region-img-dim, 0))), var(--aether-topbar-img, none) !important;',
		'  background-size: 100% 100%; background-position: center; background-repeat: no-repeat;',
		'}',
		// 这区启用时，标签行不要再自带底色（否则灰条压在图上，看起来"多叠了一层"）
		'html[data-dsh-aether][data-aether-topbar-on="1"] [data-conversation-tabs] {',
		'  background-color: transparent !important;',
		'  background-image: none !important;',
		'}',
		// 遮罩层透明（只改样式；删除宿主 React 节点会让图片查看/切换会话卡死）
		'html[data-dsh-aether] [data-aether-mask-clear="1"] { background-color: transparent !important; background-image: none !important; }',
		// 设置/图片查看的遮罩层用的是硬编码 #00000080（不是 CSS 变量），
		// 通过 CSS Modules 的 _mask 类名直接清掉底色。
		'html[data-dsh-aether] [class*="_mask"],',
		'html[data-dsh-aether] [class*="-mask"],',
		'html[data-dsh-aether] [class*="_Mask"],',
		'html[data-dsh-aether] [class*="_scrim"],',
		'html[data-dsh-aether] [class*="_backdrop"] {',
		'  background-color: rgba(0, 0, 0, 0) !important;',
		'}',
		// 壁纸层：双缓冲淡入淡出（防闪烁）
		'#dsh-aether-stage > .aether-wall { position:absolute; inset:0; z-index:1; opacity:0; transition:opacity var(--aether-transition, 420ms) ease; will-change:opacity; }',
		'#dsh-aether-stage > .aether-wall.is-on { opacity:1; }',
		'#dsh-aether-stage > .aether-wall > img, #dsh-aether-stage > .aether-wall > video { width:100%; height:100%; display:block; object-fit:cover; }',
		// 壁纸层不再无条件套 filter: brightness()。
		// 压暗（brightness < 1）改由 .aether-veil 的纯黑遮罩承担 —— 视觉等价，
		// 但省掉一次每帧全屏离屏滤镜（视频/动画壁纸因此更容易走直接 overlay）。
		// 只有需要「提亮」（brightness > 1）时才保留 filter，因为遮罩无法提亮。
		'#dsh-aether-stage[data-aether-wall-boost="on"] > .aether-wall > img,' ,
		'#dsh-aether-stage[data-aether-wall-boost="on"] > .aether-wall > video,' ,
		'#dsh-aether-stage[data-aether-wall-boost="on"] > .aether-wall > .aether-css {' ,
		'  filter: brightness(var(--aether-wall-brightness, 0.85));',
		'}',
		// veil 只做「压暗」，永远 normal 混合。
		// 旧实现用 mix-blend-mode: multiply 挂在全屏，而 dim=0 时颜色是全透明 ——
		// 等于每帧强制一次毫无可视贡献的全屏 blend pass（实测确认）。
		'#dsh-aether-stage > .aether-veil { position:absolute; inset:0; z-index:2; background: var(--aether-veil); pointer-events:none; mix-blend-mode: var(--aether-veil-blend, normal); }',
		// 纯 CSS 预设背景
		'#dsh-aether-stage .aether-css { position:absolute; inset:0; }',
		'#dsh-aether-stage .aether-css.aurora { background: radial-gradient(120% 90% at 15% 10%, #2b3a67 0%, transparent 55%), radial-gradient(100% 80% at 85% 20%, #5b3a7e 0%, transparent 60%), radial-gradient(120% 100% at 50% 100%, #12343b 0%, transparent 65%), linear-gradient(160deg, #0b1020 0%, #101a2e 50%, #0a0f18 100%); animation: aether-drift 28s ease-in-out infinite alternate; }',
		'#dsh-aether-stage .aether-css.mesh { background-color: #0e1220; background-image: radial-gradient(at 20% 25%, #3b5bdb55 0, transparent 50%), radial-gradient(at 78% 15%, #9d7cff4d 0, transparent 50%), radial-gradient(at 60% 80%, #4ed6c033 0, transparent 55%), radial-gradient(at 12% 85%, #ff9f4340 0, transparent 50%); animation: aether-drift 24s ease-in-out infinite alternate; }',
		'#dsh-aether-stage .aether-css.ocean { background: linear-gradient(180deg, #06121f 0%, #0a2233 45%, #0d3742 75%, #123f45 100%); animation: aether-tide 18s ease-in-out infinite alternate; }',
		'#dsh-aether-stage .aether-css.ember { background: radial-gradient(90% 70% at 50% 110%, #7a2a12 0%, transparent 60%), radial-gradient(70% 60% at 20% 20%, #3a1c2e 0%, transparent 60%), linear-gradient(160deg, #120a10 0%, #1d0f14 100%); animation: aether-drift 32s ease-in-out infinite alternate; }',
		'#dsh-aether-stage .aether-css.sakura { background: radial-gradient(100% 80% at 70% 15%, #f6d5e0aa 0%, transparent 55%), radial-gradient(90% 80% at 15% 70%, #cfe3f5aa 0%, transparent 60%), linear-gradient(160deg, #f7f2f6 0%, #eef1f7 100%); }',
		'#dsh-aether-stage .aether-css.stars { background-color: #05070e; background-image: radial-gradient(1.6px 1.6px at 12% 18%, #ffffffcc 50%, transparent 51%), radial-gradient(1.4px 1.4px at 38% 62%, #ffffffaa 50%, transparent 51%), radial-gradient(1.8px 1.8px at 66% 28%, #bcd4ffcc 50%, transparent 51%), radial-gradient(1.3px 1.3px at 82% 74%, #ffffff99 50%, transparent 51%), radial-gradient(1.5px 1.5px at 24% 86%, #d9e6ffbb 50%, transparent 51%), radial-gradient(1.2px 1.2px at 54% 8%, #ffffff88 50%, transparent 51%), linear-gradient(160deg, #05070e 0%, #0a1024 100%); animation: aether-twinkle 9s ease-in-out infinite alternate; }',
		'#dsh-aether-stage .aether-css.paper { background: #f6f2e9; background-image: radial-gradient(#00000008 1px, transparent 1px); background-size: 5px 5px; }',
		'@keyframes aether-drift { from { transform: scale(1.06) translate3d(-1.5%, -1%, 0); } to { transform: scale(1.12) translate3d(1.5%, 1.5%, 0); } }',
		'@keyframes aether-tide { from { transform: scale(1.08) translate3d(0, 1.2%, 0); } to { transform: scale(1.14) translate3d(0, -1.2%, 0); } }',
		'@keyframes aether-twinkle { from { opacity: .82; transform: scale(1.04); } to { opacity: 1; transform: scale(1.1); } }',
		// 像素风（9-slice 边框 + CRT）
		'html[data-dsh-aether-pixel] [role="dialog"],',
		'html[data-dsh-aether-pixel] [data-rightbar-col],',
		'html[data-dsh-aether-pixel] [data-global-panel] {',
		'  border-style: solid;',
		'  border-image-source: var(--aether-pixel-frame);',
		'  border-image-slice: 3 fill;',
		'  border-image-width: var(--aether-pixel-slice, 12px);',
		'  border-image-repeat: stretch;',
		'}',
		'html[data-dsh-aether-pixel] body { image-rendering: pixelated; }',
		'html[data-dsh-aether] code { color: var(--aether-code-fg); }',
		'html[data-dsh-aether] textarea { border-color: var(--aether-input-border, var(--aether-border-l2)) !important; }',
		'html[data-dsh-aether] input, html[data-dsh-aether] textarea, html[data-dsh-aether] [contenteditable="true"], html[data-dsh-aether] [data-composer-input] { caret-color: var(--aether-caret) !important; }',
		'#dsh-aether-scan { position:fixed; inset:0; z-index:2147483000; pointer-events:none; background: repeating-linear-gradient(180deg, rgba(0,0,0,var(--aether-scanline, .08)) 0px, rgba(0,0,0,var(--aether-scanline, .08)) 1px, transparent 1px, transparent 3px); mix-blend-mode: multiply; }',
		// 插件自己的面板/设置页样式（前缀 .aeth-，与宿主隔离）
		// 模型输出里的 **重点**：亮黄偏白（不动插件自己的面板）
		'html[data-dsh-aether] strong { color: var(--aether-strong, #ffe6a3) !important; font-weight: 650; }',
		'html[data-dsh-aether] .aeth-root strong { color: inherit !important; font-weight: 600; }',
		// 文心式渐变边框（data-aether-input="wenxin"）：
		// · 边框挂在「外层卡片」（直接包含 contenteditable 的那层 div），不画在内层输入区上
		// · 只有输入状态（:focus-within）才显示，失焦即隐藏
		// · 渐变沿边框流动（背景位移动画），节奏参考文心输入框
		'html[data-dsh-aether][data-aether-input="wenxin"] [contenteditable="true"]:not(.cm-content) {',
		'  border: none !important;',
		'  background: transparent !important;',
		'  border-radius: 0 !important;',
		'  box-shadow: none !important;',
		'}',
		// 外层卡片：定位容器；边框由 ::after 独立图层绘制（opacity 才能做淡入淡出）
		'html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host] {',
		'  position: relative !important;',
		'}',
		'html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host]::after {',
		'  content: "" !important;',
		'  position: absolute !important;',
		'  inset: 0 !important;',
		'  border-radius: inherit !important;',
		'  padding: 1.5px !important;',
		'  background: linear-gradient(100deg, var(--aether-wenxin-a, #3d7dfe), var(--aether-wenxin-b, #6a59fe), #c08bff, var(--aether-wenxin-c, #9142ff), var(--aether-wenxin-b, #6a59fe), var(--aether-wenxin-a, #3d7dfe)) !important;',
		'  background-size: 220% 100% !important;',
		'  -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0) !important;',
		'  -webkit-mask-composite: xor !important;',
		'  mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0) !important;',
		'  mask-composite: exclude !important;',
		'  opacity: 0 !important;',
		'  transition: opacity .38s ease !important;',
		'  pointer-events: none !important;',
		'  z-index: 3 !important;',
		'}',
		'html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host]:focus-within::after {',
		'  opacity: 1 !important;',
		'  animation: aether-border-flow var(--aether-border-speed, 2.4s) linear infinite,',
		'             aether-border-hue 9s ease-in-out infinite;',
		'}',
		'html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host]:focus-within {',
		'  animation: aether-border-glow 3.2s ease-in-out infinite;',
		'}',
		'@keyframes aether-border-flow {',
		'  from { background-position: 0% 50%; }',
		'  to { background-position: 220% 50%; }',
		'}',
		'@keyframes aether-border-hue {',
		'  0%, 100% { filter: hue-rotate(0deg) saturate(1); }',
		'  33% { filter: hue-rotate(-26deg) saturate(1.15); }',
		'  66% { filter: hue-rotate(22deg) saturate(1.1); }',
		'}',
		'@keyframes aether-border-glow {',
		'  0%, 100% { box-shadow: 0 0 0 2px rgba(106, 89, 254, .16), 0 0 16px rgba(106, 89, 254, .10) !important; }',
		'  50% { box-shadow: 0 0 0 3px rgba(106, 89, 254, .30), 0 0 26px rgba(106, 89, 254, .20) !important; }',
		'}',
		// 面板/设置页内容放大 + 按钮文字色
		'html[data-dsh-aether] .aeth-root { padding: 16px 22px 28px; max-width: min(1320px, 94vw); width: 100%; margin: 0 auto; box-sizing: border-box; color: var(--dsw-alias-label-primary, #e8eaed); }',
				// 面板内滚动：宿主 main 容器是定高 + overflow:hidden，内容超出就看不到了
		'html[data-dsh-aether] .aeth-root[data-aeth-surface="panel"] {',
		'  zoom: var(--aether-panel-scale, 1.15);',
		'  height: 100%;',
		'  max-height: 100%;',
		'  overflow-y: auto;',
		'  overflow-x: hidden;',
		'  overscroll-behavior: contain;',
		'  scrollbar-gutter: stable;',
		'  box-sizing: border-box;',
		'}',
		'html[data-dsh-aether] .aeth-root[data-aeth-surface="panel"]::-webkit-scrollbar { width: 10px; }',
		'html[data-dsh-aether] .aeth-root[data-aeth-surface="panel"]::-webkit-scrollbar-thumb { background: var(--dsw-alias-scrollbar-bg-l2, rgba(255,255,255,.18)); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }',
		'html[data-dsh-aether] .aeth-root[data-aeth-surface="panel"]::-webkit-scrollbar-thumb:hover { background: var(--dsw-alias-scrollbar-hover-l2, rgba(255,255,255,.28)); background-clip: content-box; }',
		'.aeth-root .aeth-btn { color: var(--dsw-alias-label-primary, #e8eaed) !important; }',
		'.aeth-root .aeth-btn.primary { color: #0b0f16 !important; font-weight: 600; }',
		'.aeth-root .aeth-btn.danger { color: var(--dsw-alias-state-error-primary, #e06c75) !important; }',
		'.aeth-root .aeth-chip { color: var(--dsw-alias-label-secondary, #c3c7ce) !important; }',
		'.aeth-root .aeth-chip.on { color: var(--aether-accent-ink, #0b0f16) !important; }',
		'.aeth-root .aeth-tab { color: var(--dsw-alias-label-secondary, #c3c7ce) !important; }',
		'.aeth-root .aeth-tab.on { color: var(--dsw-alias-label-primary, #e8eaed) !important; }',
		// 用户消息 markdown 渲染层
		'.aeth-md { display: block; white-space: normal; word-break: break-word; }',
		'.aeth-md p { margin: 0 0 .5em; }',
		'.aeth-md p:last-child { margin-bottom: 0; }',
		'.aeth-md code { padding: .1em .35em; border-radius: 4px; background: var(--dsw-alias-markdown-inline-code, rgba(255,255,255,.12)); font-family: var(--dsw-font-mono, monospace); font-size: .92em; }',
		'.aeth-md pre { padding: 10px 12px; border-radius: 8px; background: var(--aether-code-bg, rgba(0,0,0,.42)); overflow: auto; margin: .4em 0; }',
		'.aeth-md pre code { background: transparent; padding: 0; }',
		'.aeth-md ul, .aeth-md ol { margin: .3em 0; padding-left: 1.4em; }',
		'.aeth-md a { color: var(--aether-brand-blue, #7aa2ff); text-decoration: underline; text-underline-offset: 2px; }',
		'.aeth-md del { opacity: .7; }',
		// 流星尾缀画布
		'#dsh-aether-meteor { position: fixed; inset: 0; z-index: 2147482999; pointer-events: none; }',
		// 海洋小生物（参考 dsh-client-ui-aqua 的 SVG + CSS 动画方案）
		'#dsh-aether-critters { position:absolute; inset:0; z-index:3; overflow:hidden; pointer-events:none; }',
		// 粒子鲸鱼（canvas，居中，mix-blend-mode 让它像背景里的光）
		'#dsh-aether-whale { position:absolute; z-index:2; transform:translate(-50%,-50%); pointer-events:none; mix-blend-mode:screen; opacity:.92; }',
		'html[data-dsh-aether] body:not([data-ds-dark-theme]) #dsh-aether-whale { mix-blend-mode:multiply; }',
		'#dsh-aether-whale canvas { width:100%; height:100%; display:block; }',
		// 侧栏下压：内阴影（不创建 containing block，不影响 fixed 按钮）
				// 下压内阴影（3D 倾斜是主效果，这层保证任何容器都看得出"压下去"）
		'html[data-dsh-aether] [data-aether-press-shade="1"] {',
		'  box-shadow: inset 0 0 90px rgba(0, 0, 0, .30), inset 0 1px 0 rgba(255, 255, 255, .06) !important;',
		'  transition: box-shadow .16s ease, transform .16s ease;',
		'}',
'html[data-dsh-aether] [data-aether-pressed="1"] {',
		'  box-shadow: inset 0 0 90px rgba(0, 0, 0, .30) !important;',
		'  background-color: color-mix(in srgb, var(--aether-chrome-fill, rgba(34,38,47,.5)) 88%, #000) !important;',
		'  transition: box-shadow .18s ease;',
		'}',
		'#dsh-aether-critters svg { position:absolute; display:block; }',
		// 失焦 / 不可见时把小生物的 CSS 动画整体挂起：12 个常驻动画管线是真实的合成成本
		'html[data-aether-paused="1"] #dsh-aether-critters .aether-critter { animation-play-state: paused !important; }',
		'.aether-critter.fish { color:#9cc0f2; opacity:.42; animation: aether-fish-swim 12s ease-in-out infinite; will-change:transform; filter: drop-shadow(0 0 6px rgba(124,170,240,.35)); }',
		'.aether-critter.fish.fish-left { animation-name: aether-fish-swim-left; animation-duration:16s; }',
		'.aether-critter.bubble { color:#bcd6f7; opacity:0; animation: aether-bubble-rise 9s ease-in infinite; }',
		'.aether-critter.plankton { color:#a9c6ef; animation: aether-plankton 5s ease-in-out infinite; filter: drop-shadow(0 0 5px rgba(140,185,255,.5)); }',
		'@keyframes aether-fish-swim {',
		'  0% { transform: translate(0,0) rotate(-5deg); }',
		'  30% { transform: translate(40px,-15px) rotate(4deg); }',
		'  70% { transform: translate(52px,-18px) rotate(3deg); }',
		'  100% { transform: translate(0,0) rotate(-5deg); }',
		'}',
		'@keyframes aether-fish-swim-left {',
		'  0% { transform: translate(0,0) scaleX(-1) rotate(-5deg); }',
		'  30% { transform: translate(-34px,-12px) scaleX(-1) rotate(4deg); }',
		'  70% { transform: translate(-44px,-15px) scaleX(-1) rotate(3deg); }',
		'  100% { transform: translate(0,0) scaleX(-1) rotate(-5deg); }',
		'}',
		'@keyframes aether-bubble-rise {',
		'  0% { opacity:0; transform: translate(0,0); }',
		'  10% { opacity:.62; }',
		'  100% { opacity:0; transform: translate(8px,-150px); }',
		'}',
		'@keyframes aether-plankton {',
		'  0%, 100% { opacity:.16; }',
		'  50% { opacity:.55; }',
		'}',
		'.aeth-head { display:flex; gap:10px; align-items:baseline; margin-bottom: 12px; flex-wrap: wrap; }',
		'.aeth-title { font-size: 16px; font-weight: 600; }',
		'.aeth-sub { color: var(--dsw-alias-label-caption, #8b95a3); font-size: 12px; }',
		'.aeth-tabs { display:flex; gap:6px; flex-wrap:wrap; margin-bottom:14px; }',
		// 消息头像
		'.aeth-avatar { position:absolute; width:30px; height:30px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:12px; font-weight:600; color:#eaf1ff; background:rgba(34,38,47,.85); border:1px solid rgba(255,255,255,.14); box-shadow:0 3px 10px rgba(0,0,0,.35); overflow:hidden; pointer-events:none; user-select:none; z-index:3; }',
		'.aeth-avatar img { width:100%; height:100%; object-fit:cover; display:block; }',
		'.aeth-avatar-user { right:-38px; top:0px; background:rgba(65,118,230,.9); }',
		'.aeth-avatar-agent { left:-40px; top:50%; margin-top:-15px; }',
		// 用户气泡左下角装饰
		'.aeth-bubble-deco { position:absolute; left:var(--aether-deco-x, 0px); bottom:var(--aether-deco-y, -2px); font-size:17px; line-height:1; pointer-events:none; z-index:10; filter: drop-shadow(0 2px 5px rgba(0,0,0,.45)); user-select:none; }',
		'.aeth-bubble-deco img { width:24px; height:24px; object-fit:contain; display:block; border-radius:6px; }',
		'.aeth-tab { padding:5px 12px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12)); background:transparent; color:var(--dsw-alias-label-secondary,#b6bec9); cursor:pointer; font-size:12px; }',
		'.aeth-tab.on { color: var(--dsw-alias-label-primary,#fff); border-color: var(--aether-accent,#7aa2ff); background: color-mix(in srgb, var(--aether-accent,#7aa2ff) 16%, transparent); }',
		'.aeth-card { border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.1)); border-radius:14px; padding:14px 16px; margin-bottom:12px; background: var(--dsw-alias-bg-layer-1, rgba(255,255,255,.03)); }',
		'.aeth-card h3 { margin:0 0 10px; font-size:13px; font-weight:600; }',
		'.aeth-row { display:flex; align-items:center; gap:10px; margin:8px 0; flex-wrap:wrap; }',
		'.aeth-row > label { min-width:150px; font-size:12px; color: var(--dsw-alias-label-secondary,#b6bec9); }',
		'.aeth-row .aeth-grow { flex:1 1 220px; min-width:180px; }',
		'.aeth-input, .aeth-select, .aeth-range { background: var(--dsw-specific-input-major, rgba(255,255,255,.06)); color: inherit; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14)); border-radius:8px; padding:6px 9px; font-size:12px; }',
		'.aeth-input:focus, .aeth-select:focus { outline:2px solid var(--aether-accent,#7aa2ff); outline-offset:1px; }',
		'.aeth-range { padding:0; accent-color: var(--aether-accent,#7aa2ff); }',
		'.aeth-btn { padding:6px 12px; border-radius:8px; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14)); background: var(--dsw-alias-bg-layer-2, rgba(255,255,255,.06)); color: inherit; cursor:pointer; font-size:12px; }',
		'.aeth-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.1)); }',
		'.aeth-btn.primary { background: var(--aether-accent,#7aa2ff); border-color: transparent; color: var(--aether-accent-ink, #0b0f16); font-weight:600; }',
		'.aeth-btn.danger { color: var(--dsw-alias-state-error-primary,#e06c75); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary,#e06c75) 40%, transparent); }',
		'.aeth-chips { display:flex; gap:6px; flex-wrap:wrap; }',
		'.aeth-chip { padding:4px 10px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12)); background:transparent; color:var(--dsw-alias-label-secondary,#b6bec9); cursor:pointer; font-size:12px; }',
		'.aeth-chip.on { color: var(--aether-accent-ink, #0b0f16); background: var(--aether-accent,#7aa2ff); border-color:transparent; }',
		'.aeth-grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); gap:10px; }',
		'.aeth-wall { position:relative; border-radius:10px; overflow:hidden; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.12)); aspect-ratio: 16/10; background:#0b0d12; cursor:pointer; }',
		'.aeth-wall img, .aeth-wall video { width:100%; height:100%; object-fit:cover; display:block; }',
		'.aeth-wall .aeth-badge { position:absolute; left:6px; bottom:6px; font-size:10px; padding:2px 7px; border-radius:999px; background:rgba(0,0,0,.6); color:#fff; }',
		'.aeth-wall .aeth-x { position:absolute; right:4px; top:4px; width:20px; height:20px; border-radius:50%; border:none; background:rgba(0,0,0,.65); color:#fff; cursor:pointer; line-height:20px; font-size:12px; z-index:5; }',
		'.aeth-wall > img, .aeth-wall > video { pointer-events:none; }',
		'.aeth-wall.on { outline:2px solid var(--aether-accent,#7aa2ff); }',
		'.aeth-note { font-size:11px; color: var(--dsw-alias-label-caption,#8b95a3); line-height:1.6; }',
		'.aeth-kv { display:grid; grid-template-columns: 130px 1fr; gap:4px 10px; font-size:12px; }',
		'.aeth-kv b { font-weight:500; color: var(--dsw-alias-label-caption,#8b95a3); }',
		'.aeth-kv span { word-break:break-all; }',
		'.aeth-ok { color: var(--dsw-alias-state-success-primary,#4ed6a0); }',
		'.aeth-bad { color: var(--dsw-alias-state-error-primary,#e06c75); }',
		'.aeth-swatches { display:flex; gap:8px; align-items:center; }',
		'.aeth-swatch { width:26px; height:26px; border-radius:8px; border:1px solid rgba(255,255,255,.18); }',
		'.aeth-section-title { font-size:13px; font-weight:600; margin: 18px 0 8px; }',
		// 桌宠 / 挂件 / 开屏（固定定位，全部 pointer-events 可控）
		'.aeth-pet { position:fixed; z-index:2147482000; cursor:pointer; user-select:none; transition: transform .2s ease; filter: drop-shadow(0 8px 18px rgba(0,0,0,.35)); }',
		'.aeth-pet:active { transform: scale(.94); }',
		'.aeth-pet .eye { transition: transform .12s ease-out; }',
		'.aeth-widget { position:fixed; z-index:2147482000; display:flex; gap:10px; align-items:center; padding:8px 12px; border-radius:14px; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.14)); background: var(--dsw-specific-menu, rgba(24,26,32,.86)); backdrop-filter: blur(14px) saturate(1.2); color: var(--dsw-alias-label-primary,#e8eaed); font-size:12px; box-shadow: 0 10px 28px rgba(0,0,0,.28); }',
		'.aeth-widget b { font-size:14px; font-weight:600; }',
		'.aeth-widget .aeth-warn { color: var(--dsw-alias-state-warn-primary,#f5a623); }',
		'.aeth-boot { position:fixed; inset:0; z-index:2147483001; display:grid; place-items:center; background:#07090f; animation: aether-boot-out var(--aether-boot-dur, 2200ms) cubic-bezier(.4,0,.2,1) forwards; }',
		'.aeth-boot .aeth-boot-mark { width:86px; height:86px; border-radius:50%; border:3px solid transparent; border-top-color:#7aa2ff; border-right-color:#9d7cff; animation: aether-spin 1.1s linear infinite; }',
		'.aeth-boot .aeth-boot-text { margin-top:16px; font-size:12px; letter-spacing:.28em; color:#aab6d6; }',
		'@keyframes aether-spin { to { transform: rotate(360deg); } }',
		'@keyframes aether-boot-out { 0% { opacity:1 } 62% { opacity:1 } 100% { opacity:0; visibility:hidden } }',
		'.aeth-diag-overlay { position:fixed; right:14px; top:14px; z-index:2147482500; width:290px; border-radius:12px; border:1px solid var(--dsw-alias-border-l2, rgba(255,255,255,.16)); background: var(--dsw-specific-menu, rgba(18,20,26,.94)); color: var(--dsw-alias-label-primary,#e8eaed); font-size:11px; padding:10px 12px; box-shadow: 0 14px 34px rgba(0,0,0,.4); }',
		'.aeth-diag-overlay .aeth-diag-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; font-weight:600; }',
		'@media (prefers-reduced-motion: reduce) {',
		'  html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host]:focus-within { animation: none !important; }',
		'  html[data-dsh-aether][data-aether-input="wenxin"] [data-aether-input-host]::after { transition-duration: 0ms !important; animation: none !important; }',
		'  #dsh-aether-stage > .aether-wall { transition-duration: 0ms; }',
		'  #dsh-aether-stage .aether-css { animation: none !important; }',
		'  .aether-critter { animation: none !important; }',
		'  .aether-critter.bubble { opacity: 0 !important; }',
		'  .aeth-boot .aeth-boot-mark { animation: none; border-color:#7aa2ff; }',
		'  .aeth-boot { animation-duration: 260ms; }',
		'}',
	].join('\n');
}

/**
 * 找出聊天输入框的「外层卡片」并打标记（宿主类名是哈希，不能用类名锚定）。
 * 从 contenteditable 向上最多 4 层，命中第一个有非透明背景 / 类名像 card 的祖先。
 * 只会新增一个 data 属性，不改结构、不动布局。
 */
function tagInputHosts() {
	try {
		var inputs = document.querySelectorAll('[contenteditable="true"]:not(.cm-content)');
		for (var i = 0; i < inputs.length; i += 1) {
			var element = inputs[i];
			if (element.closest('.aeth-root')) continue;
			var parent = element.parentElement;
			var depth = 0;
			while (parent && depth < 4) {
				var style = null;
				try { style = window.getComputedStyle(parent); } catch (error) { style = null; }
				var bg = style ? String(style.backgroundColor || '') : '';
				var opaque = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
				var cls = String(parent.className || '');
				var looksCard = /card|input-?box|composer|inputbar/i.test(cls);
				if (opaque || looksCard) {
					if (parent.getAttribute('data-aether-input-host') !== '1') {
						parent.setAttribute('data-aether-input-host', '1');
					}
					break;
				}
				parent = parent.parentElement;
				depth += 1;
			}
		}
	} catch (error) { /* ignore */ }
}

function clearInputHosts() {
	try {
		document.querySelectorAll('[data-aether-input-host]').forEach(function (node) {
			node.removeAttribute('data-aether-input-host');
		});
	} catch (error) { /* ignore */ }
}

function ensureStyle() {
	if (A.styleEl && document.head.contains(A.styleEl)) return A.styleEl;
	var style = document.createElement('style');
	style.id = 'dsh-aether-style';
	style.textContent = buildStyleText();
	document.head.appendChild(style);
	A.styleEl = style;
	return style;
}

function removeStyle() {
	if (A.styleEl) {
		try { A.styleEl.remove(); } catch (error) { /* ignore */ }
		A.styleEl = null;
	}
}

function setVar(name, value) {
	try {
		document.documentElement.style.setProperty(name, value);
	} catch (error) { /* ignore */ }
}

function clearVar(name) {
	try {
		document.documentElement.style.removeProperty(name);
	} catch (error) { /* ignore */ }
}

// ── 金丝雀：先健康过一轮才武装 ──────────────────────────────────────────
// 每 2 秒 reconcile 一次；只要有一个关键锚点连续 N 次（默认 40 ≈ 80 秒）缺失，
// 就判定宿主 DOM 契约已变：撤掉自己注入的 CSS 与 DOM，交还官方原生布局，绝不硬撑。
// 旧实现要求 #root / body / html[data-platform] "三者同时"丢失，而 body 永远存在，
// 等于这条保护永不触发 —— 现在改为"任一关键锚点连续缺失"。
/**
 * 「契约锚点」= 本插件 CSS 真正依赖的结构。#root 与 body 是硬依赖；
 * html[data-platform] 不是 —— dsh web 构建上根本没有这个属性（实测 false），
 * 把它算进来会让金丝雀自我撤离、诊断页永远显示"锚点丢失"。
 */
function canaryContractOk(anchors) {
	return Boolean(anchors && anchors.root && anchors.body);
}

function canaryAnchors() {
	var anchors = {
		root: Boolean(document.getElementById('root')),
		body: Boolean(document.body),
		platform: Boolean(document.querySelector('html[data-platform]')),
	};
	return anchors;
}

function canaryTick() {
	if (A.canary.disabled) return;
	var anchors = canaryAnchors();
	var lost = {
		root: !anchors.root,
		body: !anchors.body,
		platform: !anchors.platform,
	};
	A.canary.lost = lost;
	// 只把「本插件 CSS 真正依赖的锚点」当契约：#root 与 body。
	// html[data-platform] 不是契约 —— dsh web 上根本没有这个属性（实测 false），
	// 把它算进"任一缺失即告警"会让金丝雀在 web 上 80 秒后自我撤离、主题直接消失。
	// 它只作为诊断信息记录，不参与判定。
	var contractLost = lost.root || lost.body;
	if (contractLost) {
		A.canary.strikes += 1;
	} else {
		A.canary.strikes = 0;
	}
	var limit = A.cfg && A.cfg.diag ? (A.cfg.diag.canaryStrikes || 40) : 40;
	if (A.canary.strikes >= limit) safeExit();
	if (A.canary.strikes > 0) pushLog('warn', '金丝雀计数', { strikes: A.canary.strikes, lost: lost });
}

function safeExit() {
	if (A.canary.disabled) return;
	A.canary.disabled = true;
	A.canary.armed = false;
	pushLog('error', '宿主 DOM 契约漂移：撤离注入，交还原生布局', { strikes: A.canary.strikes });
	try { removeStyle(); } catch (error) { /* ignore */ }
	try { removeStage(); } catch (error) { /* ignore */ }
	try {
		document.documentElement.removeAttribute('data-dsh-aether');
		document.documentElement.removeAttribute('data-dsh-aether-pixel');
		clearInputHosts();
	} catch (error) { /* ignore */ }
	notify();
	reportDiag('safe-exit');
}

function startCanary() {
	// idleEvery / idleStop 是真正的调度器；这里只记一个"是否已武装"的布尔，
	// 绝不把布尔值当定时器句柄去 clearInterval（旧实现的逻辑错乱）。
	if (A.canary.armed) return;
	A.canary.armed = true;
	idleEvery(2, canaryTick);
}

// ── 侧栏结构探针 ─────────────────────────────────────────────────────────
// 用来定位「收起后不显示官方窄栏」「按钮区遮挡会话列表时背景取错」这两个问题。
// 只读 DOM + 计算样式，不改任何东西。
function probeSidebar() {
	var out = {};
	try {
		var pick = function (el) {
			if (!el) return null;
			var cs = window.getComputedStyle(el);
			var r = el.getBoundingClientRect();
			return {
				cls: String(el.className || '').split(/\s+/).slice(0, 3).join('.').slice(0, 60),
				rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
				bg: cs.backgroundColor,
				bgi: String(cs.backgroundImage || '').slice(0, 60),
				opacity: cs.opacity,
				display: cs.display,
				visibility: cs.visibility,
				pos: cs.position,
				z: cs.zIndex,
				bd: (cs.backdropFilter && cs.backdropFilter !== 'none') ? cs.backdropFilter : null,
				overflow: cs.overflow,
			};
		};
		var sidebars = Array.prototype.slice.call(document.querySelectorAll('[class*="sidebar"], [class*="Sidebar"]'));
		// 只留面积较大的前 8 个，避免把一堆小按钮也报上来
		sidebars.sort(function (a, b) {
			var ra = a.getBoundingClientRect();
			var rb = b.getBoundingClientRect();
			return (rb.width * rb.height) - (ra.width * ra.height);
		});
		out.nodes = sidebars.slice(0, 8).map(pick);

		var root = document.documentElement;
		var cs = window.getComputedStyle(root);
		out.vars = {
			sidebarFill: String(window.getComputedStyle(document.body).getPropertyValue('--dsw-specific-sidebar-fill') || '').trim(),
			aetherSidebarBg: cs.getPropertyValue('--aether-sidebar-bg').trim(),
			aetherSidebarImg: cs.getPropertyValue('--aether-sidebar-img').trim().slice(0, 60),
			chromeFill: cs.getPropertyValue('--aether-chrome-fill').trim(),
			sidebarImgVar: cs.getPropertyValue('--aether-sidebar-img').trim() ? 'set' : 'empty',
		};

		// 收起态判定：侧栏列宽度
		var col = document.querySelector('[class*="sidebarCol"]');
		out.collapsed = col ? col.getBoundingClientRect().width < 120 : null;
		out.colWidth = col ? Math.round(col.getBoundingClientRect().width) : null;

		// 官方「侧栏收起」相关 CSS 规则（判断收起后是否存在 rail 宽度）
		out.collapseCss = (function () {
			var hits = [];
			try {
				for (var i = 0; i < document.styleSheets.length && hits.length < 12; i += 1) {
					var sheet = document.styleSheets[i];
					var rules = null;
					try { rules = sheet.cssRules; } catch (error) { continue; }
					if (!rules) continue;
					for (var j = 0; j < rules.length && hits.length < 12; j += 1) {
						var text = String(rules[j].cssText || '');
						if (text.indexOf('sidebar-collapsed') === -1) continue;
						hits.push(text.replace(/\s+/g, ' ').slice(0, 200));
					}
				}
			} catch (error) { /* ignore */ }
			return hits;
		})();

		// 其它插件在根节点上的标记（例如 sidebar-tidy 的 st-ml-on 移动布局）
		out.marks = {
			html: String(document.documentElement.className || '').slice(0, 120),
			body: String(document.body.className || '').slice(0, 80),
			frame: (function () {
				var f = document.querySelector('[class*="_frame"]');
				return f ? String(f.className || '').slice(0, 120) : null;
			})(),
			sidebarCollapsed: document.querySelectorAll('[data-sidebar-collapsed]').length,
			collapsedAttr: (function () {
				var el = document.querySelector('[data-sidebar-collapsed]');
				return el ? [String(el.className || '').slice(0, 40), el.getAttribute('data-sidebar-collapsed')] : null;
			})(),
			opener: (function () {
				var b = document.querySelector('[data-sidebar-opener]');
				if (!b) return null;
				var r = b.getBoundingClientRect();
				var cs = window.getComputedStyle(b);
				return {
					rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
					visibility: cs.visibility,
					display: cs.display,
					opacity: cs.opacity,
					parentLeading: Boolean(b.closest('[data-shell-leading]')),
					leadingPointerEvents: b.closest('[data-shell-leading]')
						? window.getComputedStyle(b.closest('[data-shell-leading]')).pointerEvents : null,
				};
			})(),
			bgPatch: (function () {
				var el = document.querySelector('.st-bg-patch');
				if (!el) return null;
				var r = el.getBoundingClientRect();
				var fill = el.querySelector('.st-bg-patch-fill');
				return {
					rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
					clip: String(getComputedStyle(el).clipPath || '').slice(0, 60),
					stageChildren: (el.querySelector('.st-bg-patch-stage') || { children: [] }).children.length,
					fillBg: fill ? window.getComputedStyle(fill).backgroundColor : null,
				};
			})(),
		};

		// #root 往下三层的结构（找出 AppFrame / 布局容器）
		out.tree = (function () {
			var root = document.getElementById('root');
			if (!root) return null;
			var walk = function (node, depth) {
				if (!node || depth > 2) return [];
				var arr = [pick(node)];
				var kids = Array.prototype.slice.call(node.children).slice(0, 6);
				for (var i = 0; i < kids.length; i += 1) arr = arr.concat(walk(kids[i], depth + 1));
				return arr;
			};
			return walk(root.firstElementChild, 0);
		})();

		// 侧栏内的按钮清单（用于按坐标点「收起」，以及判断按钮区背景）
		out.buttons = (function () {
			if (!col) return [];
			var bs = Array.prototype.slice.call(col.querySelectorAll('button, [role="button"]'));
			return bs.slice(0, 12).map(function (b) {
				var r = b.getBoundingClientRect();
				var cs = window.getComputedStyle(b);
				return {
					cls: String(b.className || '').split(/\s+/).slice(0, 2).join('.').slice(0, 46),
					label: String(b.getAttribute('aria-label') || b.title || (b.textContent || '').trim()).slice(0, 20),
					rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
					bg: cs.backgroundColor,
				};
			});
		})();

		// 侧栏内部所有"有盒子"的元素：收起态窄栏如果由侧栏自己渲染，一定在这里
		out.inner = (function () {
			if (!col) return [];
			var all = Array.prototype.slice.call(col.querySelectorAll('*'));
			var hits = [];
			for (var i = 0; i < all.length; i += 1) {
				var r = all[i].getBoundingClientRect();
				if (r.width < 4 || r.height < 4) continue;
				hits.push({ el: all[i], r: r });
			}
			hits.sort(function (a, b) { return (a.r.left - b.r.left) || (a.r.top - b.r.top); });
			return hits.slice(0, 16).map(function (h) {
				var cs = window.getComputedStyle(h.el);
				return {
					cls: String(h.el.className || '').split(/\s+/).slice(0, 2).join('.').slice(0, 46),
					rect: [Math.round(h.r.left), Math.round(h.r.top), Math.round(h.r.width), Math.round(h.r.height)],
					bg: cs.backgroundColor,
					pos: cs.position,
				};
			});
		})();

		// 左半屏所有"有面积"的元素：收起后的窄栏如果存在，一定在这里
		out.leftColumn = (function () {
			var all = Array.prototype.slice.call(document.querySelectorAll('body *'));
			var hits = [];
			for (var i = 0; i < all.length; i += 1) {
				var el = all[i];
				var r = el.getBoundingClientRect();
				if (r.height < 24) continue;
				if (r.left > 420) continue;
				if (r.width <= 0) continue;
				hits.push({ el: el, r: r });
			}
			hits.sort(function (a, b) { return (a.r.width - b.r.width) || (a.r.left - b.r.left); });
			return hits.slice(0, 14).map(function (h) {
				var cs = window.getComputedStyle(h.el);
				return {
					cls: String(h.el.className || '').split(/\s+/).slice(0, 2).join('.').slice(0, 50),
					rect: [Math.round(h.r.left), Math.round(h.r.top), Math.round(h.r.width), Math.round(h.r.height)],
					bg: cs.backgroundColor,
					ov: cs.overflow,
					vis: cs.visibility,
					op: cs.opacity,
				};
			});
		})();
	} catch (error) {
		out.error = String((error && error.message) || error).slice(0, 120);
	}
	return out;
}

/**
 * 收起/展开双态侧栏审计（诊断用，只在 diag.auditSidebar === true 时跑一次）。
 * 目的：定位「收起后没有官方窄栏」——需要知道收起态下到底还有哪些元素有盒子。
 * 会自己点一次官方的收起按钮再点回来，所以默认关闭。
 */
function runSidebarAudit() {
	try {
		var toggle = null;
		var cands = Array.prototype.slice.call(document.querySelectorAll('button'));
		for (var i = 0; i < cands.length; i += 1) {
			var cls = String(cands[i].className || '');
			if (/toggle/i.test(cls) || /收起|展开|collapse/i.test(String(cands[i].getAttribute('aria-label') || ''))) {
				toggle = cands[i];
				break;
			}
		}
		if (!toggle) { A.sidebarAudit = { error: 'no toggle button' }; return; }
		var expanded = probeSidebar();
		A.sidebarAudit = { expanded: expanded, collapsed: null, stage: 'clicking' };
		toggle.click();
		// 收起动画约 200~300ms，但宽屏下内容重排更慢；等 1800ms 再采，避免采到中间态
		setTimeout(function () {
			try {
				A.sidebarAudit.collapsed = probeSidebar();
				A.sidebarAudit.stage = 'restoring';
				// 再补一次 600ms 后的采样，用来分辨"动画未结束"和"真的收起了"
				setTimeout(function () {
					try { A.sidebarAudit.collapsedLate = probeSidebar(); } catch (error) { /* ignore */ }
				}, 600);
				// 收回原状：再点一次同一个按钮（元素可能已被重建，重新找）
				var again = null;
				var cands2 = Array.prototype.slice.call(document.querySelectorAll('button'));
				for (var j = 0; j < cands2.length; j += 1) {
					if (/toggle/i.test(String(cands2[j].className || ''))) { again = cands2[j]; break; }
				}
				if (again) again.click();
				A.sidebarAudit.stage = 'done';
				reportDiag('sidebar-audit');
			} catch (error) {
				A.sidebarAudit.error = String((error && error.message) || error).slice(0, 120);
			}
		}, 1800);
	} catch (error) {
		A.sidebarAudit = { error: String((error && error.message) || error).slice(0, 120) };
	}
}

// ── 媒体链路探针 ─────────────────────────────────────────────────────────
// 桌面版跑在 dsh-app:// 自定义协议下，<video>/<img> 的 401 只会表现成
// 「解码器打不开」，看不出是 URL、令牌还是协议层丢查询串。
// 这里用 fetch 直接量一次同一条 URL 的 HTTP 状态，结果随 diag 上报。
var MEDIA_PROBE = { last: 0, result: null, running: false };

function kickMediaProbe(force) {
	try {
		if (MEDIA_PROBE.running) return;
		var cfg = A.cfg && A.cfg.wallpaper;
		if (!cfg || !cfg.id) return;
		var now = Date.now();
		if (!force && now - MEDIA_PROBE.last < 20000) return;
		MEDIA_PROBE.last = now;
		MEDIA_PROBE.running = true;
		var url = mediaUrl(cfg.id);
		var using = /[?&]mt=/.test(url) ? 'mt' : (/[?&]token=/.test(url) ? 'page-token' : 'none');
		var controller = null;
		var timer = null;
		var init = { credentials: 'same-origin' };
		try {
			controller = new AbortController();
			init.signal = controller.signal;
			timer = setTimeout(function () { try { controller.abort(); } catch (error) { /* ignore */ } }, 4000);
		} catch (error) { controller = null; }
		fetch(url, init).then(function (res) {
			MEDIA_PROBE.result = {
				at: Date.now(),
				using: using,
				status: res.status,
				ok: res.ok,
				type: (res.headers.get('content-type') || '').slice(0, 40),
				url: url.slice(0, 160),
			};
		}).catch(function (error) {
			MEDIA_PROBE.result = { at: Date.now(), using: using, status: 0, ok: false, error: String(error && error.message).slice(0, 100), url: url.slice(0, 160) };
		}).then(function () {
			MEDIA_PROBE.running = false;
			if (timer) { try { clearTimeout(timer); } catch (error) { /* ignore */ } }
		});
	} catch (error) { /* ignore */ }
}

// ── 布局/合成探针 ───────────────────────────────────────────────────────
// 性能报告 §3.1 的关键悬念是「[data-aether-frame] 是不是全屏、是否真的挂着
// backdrop-filter」。这些数只能在渲染进程里量，而插件没有调试端口可用，
// 所以让插件自己量好、随 diag 一起上报，外部只读 /api/diag.json 即可。
function probeLayout() {
	var out = {};
	try {
		var view = { w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio || 1 };
		out.view = view;
		var frame = document.querySelector('[data-aether-frame]');
		if (frame) {
			var rect = frame.getBoundingClientRect();
			var style = window.getComputedStyle(frame);
			out.frame = {
				// 面积占比：接近 1 就说明这是"整窗 AppFrame"，全屏 blur 成立
				coverage: view.w > 0 && view.h > 0
					? Math.round((rect.width * rect.height) / (view.w * view.h) * 1000) / 1000
					: null,
				rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
				backdrop: style.backdropFilter || style.webkitBackdropFilter || 'none',
				filter: style.filter || 'none',
				willChange: style.willChange || '',
				layers: typeof style.transform === 'string' ? style.transform : '',
			};
		} else {
			out.frame = null;
		}
		var veil = document.querySelector('#dsh-aether-stage .aether-veil');
		out.veil = veil
			? { blend: window.getComputedStyle(veil).mixBlendMode, bg: window.getComputedStyle(veil).backgroundColor }
			: null;
		var media = document.querySelector('#dsh-aether-stage .aether-wall video, #dsh-aether-stage .aether-wall img, #dsh-aether-stage .aether-css');
		if (media) {
			var mediaStyle = window.getComputedStyle(media);
			out.media = {
				tag: media.tagName.toLowerCase(),
				filter: mediaStyle.filter || 'none',
				willChange: mediaStyle.willChange || '',
				videoSize: media.videoWidth ? [media.videoWidth, media.videoHeight] : null,
				rect: (function () {
					var r = media.getBoundingClientRect();
					return [Math.round(r.width), Math.round(r.height)];
				})(),
			};
		} else {
			out.media = null;
		}
		var critters = document.getElementById('dsh-aether-critters');
		out.critters = critters
			? {
				nodes: critters.childElementCount,
				animation: (function () {
					var first = critters.firstElementChild;
					if (!first) return null;
					var cs = window.getComputedStyle(first);
					return { name: cs.animationName, playState: cs.animationPlayState, filter: cs.filter || 'none', willChange: cs.willChange || '' };
				})(),
			}
			: null;
		var whale = document.querySelector('#dsh-aether-whale canvas');
		out.whaleCanvas = whale ? [whale.width, whale.height] : null;
		out.hidden = Boolean(document.hidden);
		out.focused = document.hasFocus ? document.hasFocus() : null;
		// 桌面版跑在 dsh-app:// 自定义协议下，媒体 URL 的形态与 web 不同，
		// 这几项用来判断「视频壁纸 401 / 加载失败」到底是 URL 还是令牌的问题。
		out.media = out.media || null;
		out.env = {
			origin: String(location.origin || '').slice(0, 60),
			protocol: String(location.protocol || ''),
			apiBase: String(A.apiBase || ''),
			tokenLen: A.token ? A.token.length : 0,
			mediaTokenLen: A.mediaToken ? A.mediaToken.length : 0,
			lastMediaFail: A.lastMediaFail || null,
		};
	} catch (error) {
		out.error = String((error && error.message) || error).slice(0, 120);
	}
	return out;
}

/**
 * 帧节拍采样：用 rAF 间隔的分布粗略衡量合成压力。
 * 只做 N 帧、纯测量不改状态，供 A/B 对比（例如外壳磨砂 0 vs 14px）。
 */
function probeFrames(frames) {
	var total = Math.max(6, Math.min(240, frames || 90));
	return new Promise(function (resolve) {
		var times = [];
		var last = 0;
		var done = 0;
		function step(now) {
			if (last) times.push(now - last);
			last = now;
			done += 1;
			if (done >= total) {
				times.sort(function (a, b) { return a - b; });
				var pick = function (ratio) { return Math.round(times[Math.min(times.length - 1, Math.floor(times.length * ratio))] * 100) / 100; };
				resolve({
					frames: times.length,
					median: pick(0.5),
					p90: pick(0.9),
					max: Math.round(times[times.length - 1] * 100) / 100,
					avg: Math.round(times.reduce(function (a, b) { return a + b; }, 0) / times.length * 100) / 100,
					fps: Math.round(1000 / (times.reduce(function (a, b) { return a + b; }, 0) / times.length) * 10) / 10,
				});
				return;
			}
			requestAnimationFrame(step);
		}
		requestAnimationFrame(step);
	});
}

// ── 诊断上报 ─────────────────────────────────────────────────────────────
function collectDiag() {
	var anchors = canaryAnchors();
	var tokens = {};
	try {
		var style = window.getComputedStyle(document.body);
		['--dsw-alias-bg-base', '--dsw-alias-label-primary', '--dsw-specific-sidebar-fill', '--aether-accent'].forEach(function (name) {
			tokens[name] = style.getPropertyValue(name).trim();
		});
	} catch (error) { /* ignore */ }
	return {
		version: VERSION,
		at: Date.now(),
		uptimeMs: Date.now() - A.startedAt,
		theme: { dark: isDarkTheme(), reduceMotion: shouldReduceMotion(), platform: (document.documentElement.getAttribute('data-platform') || '') },
		anchors: anchors,
		anchorsNote: anchors.platform ? null : 'html[data-platform] 缺省（非契约锚点，web 构建正常现象）',
		strikes: A.canary.strikes,
		config: A.cfg ? { mode: A.cfg.wallpaper && A.cfg.wallpaper.mode, modules: A.cfg.modules } : null,
		tokens: tokens,
		host: { ok: A.host.ok, version: A.host.version },
		effects: {
			stage: Boolean(A.stageEl && document.body.contains(A.stageEl)),
			critters: typeof CRITTERS !== 'undefined' ? CRITTERS.built : null,
			whaleParticles: typeof WHALE !== 'undefined' ? WHALE.particles.length : null,
			whaleRunning: typeof WHALE !== 'undefined' ? WHALE.running : null,
			meteorMounted: typeof METEOR !== 'undefined' ? METEOR.running : null,
			meteorCanvas: typeof METEOR !== 'undefined' ? Boolean(METEOR.canvas) : null,
			meteorEnabled: typeof meteorEnabled === 'function' ? meteorEnabled() : null,
			meteorParticles: typeof METEOR !== 'undefined' ? METEOR.particles.length : null,
			meteorSize: typeof METEOR !== 'undefined' && METEOR.canvas ? (METEOR.canvas.width + 'x' + METEOR.canvas.height) : null,
			pressRunning: Boolean(A.pressRunning),
			pressTarget: A.pressDebug || null,
			pressApplied: A.pressApplied || null,
			layout: probeLayout(),
			sidebar: probeSidebar(),
			sidebarAudit: (function () {
				// 懒触发：apply() 早期 A.cfg 还是缓存值，拿不到这个开关
				try {
					if (!A.sidebarAudit && A.cfg && A.cfg.diag && A.cfg.diag.auditSidebar === true) {
						setTimeout(function () { try { runSidebarAudit(); } catch (error) { /* ignore */ } }, 50);
					}
				} catch (error) { /* ignore */ }
				return A.sidebarAudit || null;
			})(),
			// 媒体链路探针改为手动触发（window.__DSH_AETHER_THEME__.probeMedia()）：
			// dsh-app:// 下对媒体流的 fetch 会悬挂、abort 不一定回调，
			// 放在每 60s 的自动上报里只会让 diag 里这一项永远是 null。
			mediaProbe: MEDIA_PROBE.result,
			wallpaper: {
				mode: A.cfg && A.cfg.wallpaper ? A.cfg.wallpaper.mode : null,
				source: A.cfg && A.cfg.wallpaper ? A.cfg.wallpaper.source : null,
				id: A.cfg && A.cfg.wallpaper ? A.cfg.wallpaper.id : null,
				layers: A.layerEls ? A.layerEls.length : null,
				videoConnected: A.videoEl ? Boolean(A.videoEl.isConnected) : null,
				videoPaused: A.videoEl ? A.videoEl.paused : null,
				videoTime: A.videoEl ? Math.round(A.videoEl.currentTime * 10) / 10 : null,
				currentKey: A.currentWallKey || null,
				cached: (function () {
					try {
						var raw = window.localStorage.getItem(STORAGE_KEY);
						var parsed = raw ? JSON.parse(raw) : null;
						return parsed && parsed.wallpaper ? parsed.wallpaper.mode : null;
					} catch (error) { return null; }
				})(),
				host: A.host && A.host.remoteWallpaperMode ? A.host.remoteWallpaperMode : null,
			},
			titlebarBg: (function () {
				try {
					var frame = document.querySelector('[data-aether-frame]');
					var out = {
						frame: frame ? String(frame.className || '').slice(0, 40) : null,
						// 宿主是否打了 Windows 标题栏标记：没有它，顶栏背景规则整条不生效
						hasWindowTitlebar: document.documentElement.hasAttribute('data-windows-titlebar'),
						locate: A.frameDiag || null,
						topbarVar: String(window.getComputedStyle(document.documentElement).getPropertyValue('--aether-topbar-img') || '').slice(0, 60),
						titlebarVar: String(window.getComputedStyle(document.documentElement).getPropertyValue('--aether-titlebar-img') || '').slice(0, 60),
						topbarBgVar: String(window.getComputedStyle(document.documentElement).getPropertyValue('--aether-topbar-bg') || '').slice(0, 40),
					};
					if (frame) {
						var style = window.getComputedStyle(frame, '::before');
						out.image = String(style.backgroundImage || '').slice(0, 60);
						out.color = String(style.backgroundColor || '').slice(0, 40);
					}
					return out;
				} catch (error) { return null; }
			})(),
			topbar: {
				tabs: document.querySelectorAll('[data-conversation-tabs]').length,
				marked: document.querySelectorAll('[data-aether-topbar]').length,
				markedClasses: Array.prototype.map.call(document.querySelectorAll('[data-aether-topbar]'), function (n) { return String(n.className || '').slice(0, 40); }),
			},
			avatars: {
				statusRows: document.querySelectorAll('[data-aether-status]').length,
				userRows: document.querySelectorAll('[class*="userRow"]').length,
				agentRows: document.querySelectorAll('[class*="assistantRow"], [class*="assistant"], [class*="markdown"]').length,
				nodes: document.querySelectorAll('.aeth-avatar').length,
				enabled: A.cfg && A.cfg.avatars ? A.cfg.avatars.enabled : null,
			},
			bubbleDeco: {
				bubbles: document.querySelectorAll('[data-message-bubble]').length,
				userStack: document.querySelectorAll('[class*="userStack"]').length,
				candidates: document.querySelectorAll('[data-message-bubble], [class*="userStack"], [class*="userBubble"], [data-message-role="user"]').length,
				decos: document.querySelectorAll('.aeth-bubble-deco').length,
				enabled: A.cfg && A.cfg.bubbleDecoration ? A.cfg.bubbleDecoration.enabled : null,
				image: A.cfg && A.cfg.bubbleDecoration ? A.cfg.bubbleDecoration.image : null,
				text: A.cfg && A.cfg.bubbleDecoration ? A.cfg.bubbleDecoration.text : null,
			},
			glow: Boolean(A.cfg && A.cfg.fx && A.cfg.fx.glow !== false),
			fxModule: moduleOn('fx'),
		},
		errors: A.logs.filter(function (entry) { return entry.level === 'error' || entry.level === 'warn'; }).slice(-10),
	};
}

function reportDiag(reason) {
	var payload = collectDiag();
	payload.reason = reason || 'periodic';
	A.lastDiag = payload;
	notify();
	try {
		apiFetch('/api/diag', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(payload),
		}).catch(function () { /* Host 不在线就算了，面板里仍能看到本地诊断 */ });
	} catch (error) { /* ignore */ }
	return payload;
}

// ── 订阅（面板/挂件及时刷新） ────────────────────────────────────────────
function subscribe(fn) {
	A.subscribers.push(fn);
	return function () {
		var index = A.subscribers.indexOf(fn);
		if (index !== -1) A.subscribers.splice(index, 1);
	};
}

/**
 * 全局「暂停装饰性绘制」开关。
 * 触发条件：document.hidden 或窗口没有焦点。
 * 实测（真实桌面）：窗口被 DevTools 挡住、hasFocus()=false 时，
 * 视频仍在解码、鲸鱼仍 26fps、12 个小生物仍在跑 —— 纯浪费。
 */
function setDecorPaused(paused, reason) {
	var next = Boolean(paused);
	if (A.idle.paused === next) return;
	A.idle.paused = next;
	try {
		if (next) document.documentElement.setAttribute('data-aether-paused', '1');
		else document.documentElement.removeAttribute('data-aether-paused');
	} catch (error) { /* ignore */ }
	try {
		if (next) { if (A.videoEl) A.videoEl.pause(); }
		else { ensureVideoPlaying(); }
	} catch (error) { /* ignore */ }
	pushLog('info', next ? '装饰层暂停' : '装饰层恢复', { reason: reason || '', hidden: document.hidden });
}

function decorShouldPause() {
	try {
		// 只看 document.hidden（最小化 / 切到别的窗口被完全遮挡那种）。
		// **不要**看 document.hasFocus()：Electron 里它有大量误报——实测窗口明明
		// 在最前面、用户正看着，hasFocus() 也返回 false，结果视频被永久 pause，
		// 表现为「视频背景消失、变成无背景」。这个代价远大于省下的那点动画开销。
		if (document.hidden) return true;
	} catch (error) { /* ignore */ }
	return false;
}

/** 焦点/可见性变化 → 重新计算暂停态（带 200ms 去抖，避免切窗时抖动） */
function syncDecorPause(reason) {
	try {
		if (A.idle.idleTimer) clearTimeout(A.idle.idleTimer);
		A.idle.idleTimer = setTimeout(function () {
			A.idle.idleTimer = null;
			setDecorPaused(decorShouldPause(), reason);
		}, 200);
	} catch (error) { /* ignore */ }
}

function watchDecorPause() {
	try {
		if (A.idle.watched) return;
		A.idle.watched = true;
		document.addEventListener('visibilitychange', function () { syncDecorPause('visibility'); });
		window.addEventListener('focus', function () { syncDecorPause('focus'); });
		// 任何一次真实交互都补一次续播：即使状态机被历史遗留的 pause 卡住也能自愈
		var wake = function () { try { ensureVideoPlaying(); } catch (error) { /* ignore */ } };
		window.addEventListener('pointerdown', wake, { passive: true });
		window.addEventListener('keydown', wake, { passive: true });
		window.addEventListener('focus', wake, { passive: true });
		syncDecorPause('init');
	} catch (error) { /* ignore */ }
}

function unwatchDecorPause() {
	try {
		if (A.idle.idleTimer) clearTimeout(A.idle.idleTimer);
		A.idle.idleTimer = null;
		A.idle.paused = false;
		A.idle.watched = false;
		document.documentElement.removeAttribute('data-aether-paused');
	} catch (error) { /* ignore */ }
}

/** 显示一条面板提示；ms > 0 时自动消失。 */
function toast(text, ms) {
	A.toast = String(text || '');
	notify();
	if (ms && ms > 0) {
		var expected = A.toast;
		setTimeout(function () {
			if (A.toast !== expected) return;   // 期间被新提示替换了，别清掉
			A.toast = '';
			notify();
		}, ms);
	}
}

/**
 * 临时抑制面板重渲染。
 * 拖滑杆时每帧 notify 会把 3170 节点的面板整树重渲染（实测 5.6ms/次、16.9fps）。
 * CSS 变量本来就在 applyAppearance 里实时写了，所以拖动期间可以先不 notify，
 * 松手时再补一次。
 */
function quietNotifyBegin() {
	A.quietNotify = (A.quietNotify || 0) + 1;
}

function quietNotifyEnd() {
	A.quietNotify = Math.max(0, (A.quietNotify || 0) - 1);
	if (A.quietNotify === 0) notify();
}

function notify() {
	if (A.quietNotify > 0) return;
	A.subscribers.slice().forEach(function (fn) {
		try { fn(); } catch (error) { /* 单个订阅者出错不影响其他 */ }
	});
}

/** 一键设定「主题引擎」总开关：顶层 enabled 与 modules.theme 必须同步，否则两个开关各说各话。 */
function setThemeEnabled(cfg, value) {
	if (!cfg) return cfg;
	cfg.enabled = Boolean(value);
	cfg.modules = cfg.modules || {};
	cfg.modules.theme = Object.assign({}, cfg.modules.theme || {}, { enabled: Boolean(value) });
	return cfg;
}

function moduleOn(name) {
	try {
		return Boolean(A.cfg && A.cfg.enabled !== false && A.cfg.modules && A.cfg.modules[name] && A.cfg.modules[name].enabled);
	} catch (error) {
		return false;
	}
}
