/**
 * Service Worker FDC v5: уборщик кэшей + офлайн-оболочка.
 *
 * Две обязанности, и они не конфликтуют, потому что разделены по стратегии:
 *
 *  1) уборка: снести кэши прошлых схем (`fdc-v5-*`) и прошлых сборок
 *     (`fdc-shell-<другой build id>`), иначе браузер застревает на старом
 *     index.html, чьи `assets/*` уже удалены (404 / NS_ERROR_CORRUPTED_CONTENT);
 *  2) офлайн: держать оболочку текущей сборки и отдавать её, когда сети нет.
 *
 * Главный инвариант — НАВИГАЦИЯ СЕТЕВАЯ ПЕРВОЙ. Кэш для HTML включается только
 * при падении сети. Кэш-первый HTML — это ровно тот баг, ради которого появился
 * уборщик, поэтому он запрещён и проверяется тестом.
 *
 * Плейсхолдеры base path и build id подставляет scripts/deploy-pages.sh:
 * build id обязателен, иначе sw.js не меняется между деплоями и браузер
 * не видит обновления воркера.
 */
const LEGACY_CACHE_PREFIX = 'fdc-v5-';
const SHELL_CACHE_PREFIX = 'fdc-shell-';
const BASE_PATH = '/fintwin-fdc-pages/';
const SW_BUILD_ID = '20261205142519-452608c';
const SHELL_CACHE = `${SHELL_CACHE_PREFIX}${SW_BUILD_ID}`;
const SHELL_URLS = [BASE_PATH, `${BASE_PATH}index.html`, `${BASE_PATH}manifest.json`];
const ASSETS_MARKER = '/assets/';
/** Куда падать, если запрошенной страницы в кэше нет (SPA-маршруты). */
const SHELL_FALLBACKS = [`${BASE_PATH}index.html`, BASE_PATH];

/** Есть ли в кэше HTML-оболочка — признак браузера, застрявшего на старом shell. */
const hasCachedShell = async (cacheName) => {
	const cache = await caches.open(cacheName);
	for (const url of SHELL_FALLBACKS) {
		if (await cache.match(url)) return true;
	}
	return false;
};

/**
 * Удаляет кэши прошлых схем и прошлых сборок.
 *
 * @returns {Promise<boolean>} `true`, если в них лежала HTML-оболочка.
 */
const purgeStaleCaches = async () => {
	const staleNames = (await caches.keys()).filter(
		(name) =>
			name.startsWith(LEGACY_CACHE_PREFIX) ||
			(name.startsWith(SHELL_CACHE_PREFIX) && name !== SHELL_CACHE)
	);
	let hadShell = false;
	for (const name of staleNames) {
		if (!hadShell) hadShell = await hasCachedShell(name);
		await caches.delete(name);
	}
	return hadShell;
};

/** Перезагружает окна, застрявшие на устаревшей оболочке. */
const reloadStuckClients = async () => {
	const openedWindows = await self.clients.matchAll({ type: 'window' });
	await Promise.all(
		openedWindows.map((client) => {
			try {
				return Promise.resolve(client.navigate(client.url)).catch(() => null);
			} catch {
				return null;
			}
		})
	);
};

/**
 * Кладёт оболочку текущей сборки в кэш.
 *
 * `cache: 'reload'` обязателен: без него precache может сохранить старый ответ
 * из HTTP-кэша браузера (GitHub Pages отдаёт `max-age=600`), и «офлайн» будет
 * показывать прошлую версию.
 */
const precacheShell = async () => {
	const cache = await caches.open(SHELL_CACHE);
	await Promise.all(
		SHELL_URLS.map(async (url) => {
			try {
				const response = await fetch(url, { cache: 'reload' });
				if (!response || !response.ok) return;
				await cache.put(url, response.clone());
			} catch {
				// Сети нет на install — не повод ломать установку: оболочка
				// дозаполнится при первой навигации.
			}
		})
	);
};

/** Ответ можно кэшировать: только успешный и не partial. */
const isCacheable = (response) => Boolean(response) && response.ok === true;

/**
 * Навигация: сеть первой, кэш — только когда сети нет.
 *
 * Это компромисс между «всегда свежий HTML» и «работает без интернета», и он
 * единственный безопасный: кэш-первый HTML возвращает баг со старым shell.
 */
const networkFirst = async (request) => {
	const cache = await caches.open(SHELL_CACHE);
	try {
		const response = await fetch(request);
		if (isCacheable(response)) await cache.put(request, response.clone());
		return response;
	} catch (error) {
		for (const fallback of [request, ...SHELL_FALLBACKS]) {
			const cached = await cache.match(fallback);
			if (cached) return cached;
		}
		throw error;
	}
};

/** Ассеты: кэш первым — их имена содержат хеш, подмены «на живую» не бывает. */
const cacheFirst = async (request) => {
	const cache = await caches.open(SHELL_CACHE);
	const cached = await cache.match(request);
	if (cached) return cached;
	const response = await fetch(request);
	if (isCacheable(response)) await cache.put(request, response.clone());
	return response;
};

/**
 * Единственная точка перехвата запросов.
 *
 * Не перехватываем: не-GET, чужие origin (шрифты) и пути вне base path.
 * Иначе кэш начинает отвечать за то, чем не владеет.
 */
const handleFetch = (event) => {
	const request = event.request;
	if (request.method !== 'GET') return;

	let url;
	try {
		url = new URL(request.url);
	} catch {
		return;
	}
	if (url.origin !== self.location.origin) return;
	if (!url.pathname.startsWith(BASE_PATH)) return;

	if (request.mode === 'navigate') {
		event.respondWith(networkFirst(request));
		return;
	}

	if (url.pathname.includes(ASSETS_MARKER)) {
		event.respondWith(cacheFirst(request));
	}
};

self.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			await precacheShell();
			await self.skipWaiting();
		})()
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			console.info('[sw] FDC v5', SW_BUILD_ID, 'activating');
			const stuck = await purgeStaleCaches();
			await self.clients.claim();
			// Перезагружаем только застрявших: у клиента без кэша оболочки нет,
			// значит и ломаться нечему.
			if (stuck) await reloadStuckClients();
		})()
	);
});

self.addEventListener('fetch', handleFetch);
