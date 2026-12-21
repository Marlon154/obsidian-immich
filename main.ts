import { App, Editor, MarkdownFileInfo, MarkdownView, Modal, Notice, Plugin, PluginSettingTab, SecretComponent, Setting, TFile, normalizePath, requestUrl } from 'obsidian';
import type * as NodeHttp from 'http';
import type * as NodeHttps from 'https';

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

// On desktop, Node's http/https modules bypass Chromium's Private Network Access
// restriction, which otherwise blocks requests to an Immich server on a private
// IP. On mobile (Capacitor) those modules do not exist, so fall back to
// Obsidian's requestUrl there.
let nodeHttp: typeof NodeHttp | null = null;
let nodeHttps: typeof NodeHttps | null = null;
try {
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	nodeHttp = require('http') as typeof NodeHttp;
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	nodeHttps = require('https') as typeof NodeHttps;
} catch {
	// Mobile: no Node modules.
}
// require() may return undefined on mobile without throwing.
if (typeof nodeHttp?.request !== 'function' || typeof nodeHttps?.request !== 'function') {
	nodeHttp = null;
	nodeHttps = null;
}

interface HttpRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
}

interface HttpResponse {
	status: number;
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
	text: string;
	// null when the body is not JSON.
	json: unknown;
}

function makeResponse(status: number, headers: Record<string, string>, arrayBuffer: ArrayBuffer): HttpResponse {
	// Decoded lazily: a downloaded photo is never read as text.
	let text: string | null = null;
	let json: unknown;
	let parsed = false;
	const decode = (): string => {
		if (text === null) text = new TextDecoder().decode(arrayBuffer);
		return text;
	};
	return {
		status,
		headers,
		arrayBuffer,
		get text() {
			return decode();
		},
		get json() {
			if (!parsed) {
				parsed = true;
				try { json = JSON.parse(decode()); } catch { json = null; }
			}
			return json;
		}
	};
}

function nodeRequest(params: HttpRequest): Promise<HttpResponse> {
	return new Promise((resolve, reject) => {
		const parsed = new URL(params.url);
		const transport = parsed.protocol === 'https:' ? nodeHttps : nodeHttp;
		if (!transport) {
			reject(new Error('Node HTTP transport is not available.'));
			return;
		}
		const req = transport.request({
			// URL keeps the brackets around IPv6 literals; Node wants them off.
			hostname: parsed.hostname.replace(/^\[(.*)\]$/, '$1'),
			port: parsed.port || undefined,
			path: parsed.pathname + parsed.search,
			method: params.method ?? 'GET',
			headers: params.headers ?? {}
		}, res => {
			const chunks: Uint8Array[] = [];
			res.on('data', (chunk: Uint8Array) => chunks.push(chunk));
			res.on('error', reject);
			res.on('end', () => {
				const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.byteLength;
				}
				const arrayBuffer = bytes.buffer;
				const headers: Record<string, string> = {};
				for (const [name, value] of Object.entries(res.headers)) {
					if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
				}
				resolve(makeResponse(res.statusCode ?? 0, headers, arrayBuffer));
			});
		});
		req.on('error', reject);
		if (params.body !== undefined) req.write(params.body);
		req.end();
	});
}

// Never throws on an HTTP error status; the caller decides what a status means.
async function httpRequest(params: HttpRequest): Promise<HttpResponse> {
	if (nodeHttp) {
		return nodeRequest(params);
	}
	const result = await requestUrl({
		url: params.url,
		method: params.method ?? 'GET',
		headers: params.headers ?? {},
		...(params.body !== undefined ? {body: params.body} : {}),
		throw: false
	});
	return makeResponse(result.status, result.headers, result.arrayBuffer);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

// Whether an insert links back to Immich or saves a copy into the vault.
type InsertMode = 'link' | 'download';
// How a link back to Immich is written into the note. A code block stores only
// asset IDs - the server URL and credentials are resolved from settings when the
// note is rendered. A full URL embeds everything directly in the note.
type LinkFormat = 'codeblock' | 'url';
// The renditions Immich can serve. Everything except 'original' is transcoded
// server-side to a format Obsidian can display.
type RenditionSize = 'original' | 'fullsize' | 'preview' | 'thumbnail';

interface PluginSettings {
	immichUrl: string;
	// Optional. When empty the picker browses the whole library.
	immichAlbum: string;
	// IDs of entries in Obsidian's keychain. The secret values themselves are
	// never persisted here - only the name that points at them.
	immichApiKeySecret: string;
	immichAlbumKeySecret: string;
	// Plaintext credentials written by versions before 0.4.0. These are only
	// read so that they can be offered for migration into the keychain, and are
	// cleared once the user accepts.
	immichApiKey?: string;
	immichAlbumKey?: string;

	insertMode: InsertMode;
	linkFormat: LinkFormat;
	downloadSize: RenditionSize;
	reencode: boolean;
	maxEdge: number;
	jpegQuality: number;
	reuseExistingDownloads: boolean;
	renditionFallback: boolean;
}

const DEFAULT_SETTINGS: PluginSettings = {
	immichUrl: '',
	immichAlbum: '',
	immichApiKeySecret: '',
	immichAlbumKeySecret: '',
	// Linking is the pre-0.7.0 behaviour, so upgrades change nothing until asked.
	insertMode: 'link',
	linkFormat: 'codeblock',
	// 'preview' rather than 'original': Immich transcodes it, so it is always
	// something Obsidian can render. See isRenderable().
	downloadSize: 'preview',
	reencode: false,
	maxEdge: 2048,
	jpegQuality: 0.85,
	reuseExistingDownloads: true,
	renditionFallback: true
}

function clamp(value: number, min: number, max: number, fallback: number): number {
	if (!Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

const API_KEY_SECRET_ID = 'immich-api-key';
const ALBUM_KEY_SECRET_ID = 'immich-album-share-key';

// The credentials the plugin actually talks to Immich with, with the secrets
// resolved out of the keychain. Deliberately kept separate from PluginSettings
// so that secret values can never be handed to saveData().
interface ImmichCredentials {
	immichUrl: string;
	immichAlbum: string;
	immichApiKey: string;
	immichAlbumKey: string;
}

interface ImmichAsset {
	id: string;
	type: string;
	fileName: string;
	// ISO timestamp, kept as the raw string - only ever shown as a date and
	// matched as text, so there is no reason to parse it.
	taken: string;
	place: string;
	// Native pixel dimensions, 0 when Immich does not report them. Used only to
	// reserve the right shape before the thumbnail loads.
	width: number;
	height: number;
	// Only consulted when naming a downloaded original; Immich marks it optional.
	mimeType: string;
}

// Every field below comes off the wire, so a value that is not a string is a
// server that does not match what this plugin expects. Coercing it with String()
// would quietly produce "[object Object]" and put that in a filename or a URL.
function asText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number') return String(value);
	return '';
}

// Narrows a JSON body to something indexable. requestUrl types `json` as `any`,
// which spreads untyped values through everything that touches a response.
function asObject(value: unknown): Record<string, unknown> {
	return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

// Immich returns a large asset object; keep only what the picker displays or
// searches on, since the whole album is held in memory.
function toImmichAsset(raw: Record<string, unknown>): ImmichAsset {
	const exif = asObject(raw['exifInfo']);
	const place = [exif['city'], exif['country']].map(asText).filter(Boolean).join(', ');
	return {
		id: asText(raw['id']),
		type: asText(raw['type']),
		fileName: asText(raw['originalFileName']),
		taken: asText(raw['localDateTime']) || asText(raw['fileCreatedAt']),
		place: place,
		width: Number(raw['width'] ?? exif['exifImageWidth'] ?? 0) || 0,
		height: Number(raw['height'] ?? exif['exifImageHeight'] ?? 0) || 0,
		mimeType: asText(raw['originalMimeType'])
	};
}

// Everything the search box matches against, precomputed per asset.
function assetHaystack(asset: ImmichAsset): string {
	return [asset.fileName, asset.place, asset.taken.slice(0, 10), asset.type].join(' ').toLowerCase();
}

function matchesQuery(asset: ImmichAsset, tokens: string[]): boolean {
	if (tokens.length === 0) return true;
	const haystack = assetHaystack(asset);
	// Every token must match somewhere, so extra words narrow rather than widen.
	return tokens.every(token => haystack.includes(token));
}

interface AlbumCache {
	albumName: string;
	assets: ImmichAsset[];
	fingerprint: string;
}

let cachedResult: AlbumCache | null = null;

function normalizeImmichUrl(value: string): string {
	return value.trim().replace(/\/+$/, '');
}

// This one setting decides where the API key gets sent, and the value is also
// used as an <img> src and written into the user's notes, so anything that is
// not a plain http(s) origin is rejected rather than carried through to those
// sinks. Returns the problem to show the user, or null when the URL is usable.
function immichUrlProblem(value: string): string | null {
	if (!value) {
		return 'The Immich URL is not set.';
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		// Left unparsed this surfaces later as a bare TypeError from whichever
		// request happened to be built first.
		return 'The Immich URL is not a valid URL. It should look like https://immich.example.com.';
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return 'The Immich URL must start with http:// or https://.';
	}
	return null;
}

// The setup instructions have the user copy a share URL and pick the key out of
// it, so the whole URL routinely ends up stored instead. Immich then receives a
// URL where it expects a token and answers 401, which is an unhelpful way to
// find out. Accept either form.
function normalizeAlbumShareKey(value: string): string {
	let key = value.trim();
	const marker = key.lastIndexOf('/share/');
	if (marker !== -1) {
		key = key.slice(marker + '/share/'.length);
	}
	// Drop anything after the key itself, plus any trailing separators.
	key = key.split(/[?#]/)[0];
	return key.replace(/\/+$/, '');
}

function resolveCredentials(app: App, settings: PluginSettings): ImmichCredentials {
	const readSecret = (id: string): string => {
		if (!id) return '';
		return app.secretStorage.getSecret(id) ?? '';
	};
	// Plaintext credentials from before the keychain migration keep working
	// until the user moves them, so that upgrading does not break the plugin.
	return {
		immichUrl: settings.immichUrl,
		immichAlbum: settings.immichAlbum.trim(),
		immichApiKey: (readSecret(settings.immichApiKeySecret) || settings.immichApiKey || '').trim(),
		// Normalized on read rather than on input: the value lives in the
		// keychain, which the user edits through Obsidian's own UI.
		immichAlbumKey: normalizeAlbumShareKey(readSecret(settings.immichAlbumKeySecret) || settings.immichAlbumKey || '')
	};
}

// Asset media is authenticated with the album share key when an album and its
// share key are both configured: it is the less privileged credential, and it
// is the one that ends up written into notes. Without an album the picker
// browses the whole library, which a share key cannot reach, so the API key is
// used instead.
function usesShareKey(creds: ImmichCredentials): boolean {
	return !!(creds.immichAlbum && creds.immichAlbumKey);
}

function mediaAuthQuery(creds: ImmichCredentials): string {
	return usesShareKey(creds)
		? 'key=' + encodeURIComponent(creds.immichAlbumKey)
		: 'apiKey=' + encodeURIComponent(creds.immichApiKey);
}

// Rendering a code block never writes a URL into the note, so it prefers the
// key that can see any asset - a code block may reference something outside
// the configured album.
function renderAuthQuery(creds: ImmichCredentials): string {
	return creds.immichApiKey
		? 'apiKey=' + encodeURIComponent(creds.immichApiKey)
		: 'key=' + encodeURIComponent(creds.immichAlbumKey);
}

// Identifies the credentials the cache was built from, so that changing the
// instance/album - or rotating a secret in the keychain - invalidates it
// instead of showing stale assets.
function credentialsFingerprint(creds: ImmichCredentials): string {
	return JSON.stringify([creds.immichUrl, creds.immichAlbum, creds.immichApiKey, creds.immichAlbumKey]);
}

function apiHeaders(creds: ImmichCredentials): Record<string, string> {
	return {
		'Accept': 'application/json',
		'x-api-key': creds.immichApiKey
	};
}

// The permissions the plugin's API key needs. `asset.read` is the one that
// existing keys tend to lack, since it only became necessary when Immich v3
// moved album listing to the search API.
const REQUIRED_PERMISSIONS = 'server.about, album.read, asset.read, and asset.view (plus asset.download ' +
	'to download into the vault without an album share key)';

// Which credential a given request is authenticated by, so that a rejection can
// point at the setting that actually needs fixing. Asset media is fetched with
// the album share key; everything else uses the API key.
type AuthKind = 'api-key' | 'share-key' | 'share-key-download';

// Downloading an original is gated by the share link's download permission,
// which is a different switch from the one that lets thumbnails be viewed.
const SHARE_DOWNLOAD_HINT = 'Downloading full-size assets requires the album share link to have ' +
	'"Allow public user to download" enabled in Immich. Alternatively set the downloaded size to ' +
	'Medium in the plugin settings, which does not need it.';

function describeHttpFailure(status: number, context: string, auth: AuthKind): string {
	switch (status) {
		case 401:
			if (auth === 'share-key-download') {
				return 'Immich rejected the request (401) while ' + context + '. ' + SHARE_DOWNLOAD_HINT;
			}
			return auth === 'share-key'
				? 'Immich rejected the album share key (401) while ' + context + '. Check it in the plugin ' +
					'settings - it should be only the key from the end of the share URL, not the whole URL.'
				: 'Immich rejected the API key (401) while ' + context + '. Check the API key in the plugin settings.';
		case 403:
			if (auth === 'share-key-download') {
				return 'Immich denied access (403) while ' + context + '. ' + SHARE_DOWNLOAD_HINT;
			}
			return auth === 'share-key'
				? 'Immich denied access (403) while ' + context + '. The album share link may have expired, or ' +
					'the album share key may be wrong.'
				: 'Immich denied access (403) while ' + context + '. The API key is most likely missing a ' +
					'required permission - this plugin needs ' + REQUIRED_PERMISSIONS + '.';
		case 400:
			// Smart search is the one call that depends on the server having
			// machine learning turned on, so a rejected request usually means that.
			return 'Immich rejected the request (400) while ' + context +
				'. Smart search requires machine learning to be enabled on your Immich server.';
		case 404:
			return 'Immich returned not found (404) while ' + context + '. Check the Immich URL and album ID.';
		default:
			return 'Immich returned status ' + status + ' while ' + context + '.';
	}
}

// requestUrl throws its own opaque "Request failed, status NNN" for any 4xx/5xx,
// which hides which permission or setting is actually at fault. Handle the
// status directly so the failure can be explained in terms the user can act on.
async function immichRequest(params: HttpRequest, context: string, auth: AuthKind = 'api-key'): Promise<HttpResponse> {
	const result = await httpRequest(params);
	if (result.status < 200 || result.status >= 300) {
		throw new Error(describeHttpFailure(result.status, context, auth));
	}
	return result;
}

function hasLegacyPlaintextSecrets(settings: PluginSettings): boolean {
	return !!(settings.immichApiKey || settings.immichAlbumKey);
}

// Secret IDs must be lowercase alphanumeric with optional dashes. Pick the
// plain name when it is free, otherwise suffix it so that migrating never
// overwrites a secret another plugin (or an earlier vault) already owns.
function availableSecretId(app: App, preferredId: string): string {
	const taken = new Set(app.secretStorage.listSecrets());
	if (!taken.has(preferredId)) return preferredId;
	for (let i = 2; i < 100; i++) {
		const candidate = preferredId + '-' + i;
		if (!taken.has(candidate)) return candidate;
	}
	throw new Error('Could not find an unused secret ID for ' + preferredId);
}

function describeException(exception: unknown): string {
	return exception instanceof Error ? exception.message : String(exception);
}

// Asset URLs carry the album share key in their query string, so anything that
// reaches the user - a Notice, a console line, a message they paste into an
// issue - has to have the query stripped off first.
function withoutQuery(url: string): string {
	const at = url.indexOf('?');
	return at === -1 ? url : url.slice(0, at);
}

// Videos are inserted as an HTML tag, so anything interpolated into an
// attribute has to be unable to close it.
function escapeAttribute(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Walks the credentials in the order they are needed, so a failure points at
// the one setting that is actually wrong: the URL and API key have to work
// before the album ID is meaningful, and the album has to load before the share
// key can be tried against an asset. Everything is reported through Notice -
// status codes are already translated into actionable text by
// describeHttpFailure, so there is nothing useful left for the console.
async function testConnection(creds: ImmichCredentials) {
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) {
		new Notice(urlProblem);
		return;
	}
	if (!creds.immichApiKey) {
		new Notice('The Immich API key is not set.');
		return;
	}

	const url = new URL(creds.immichUrl + '/api/server/about');
	new Notice("Testing connection to " + url.toString());
	try {
		await immichRequest({
			url: url.toString(),
			headers: apiHeaders(creds)
		}, 'contacting the server');
		new Notice("Connection successful");
	} catch(exception) {
		new Notice("Failed to connect to " + creds.immichUrl + ". " + describeException(exception));
		// Nothing further can succeed without a reachable server.
		return;
	}

	try {
		await searchLibrary(creds, 1, 1, '', '');
		new Notice("API key valid - library search works.");
	} catch(exception) {
		new Notice("Failed to search the library. " + describeException(exception));
	}

	if (!creds.immichAlbum) {
		new Notice("No album ID configured - the picker will browse the whole library.");
		return;
	}

	const url2 = new URL(creds.immichUrl + '/api/albums/' + creds.immichAlbum);
	let album: Record<string, unknown> | null = null;
	try {
		const result = await immichRequest({
			url: url2.toString(),
			headers: apiHeaders(creds)
		}, 'loading the album');
		album = asObject(result.json);
		new Notice("Album access successful - found " + asText(album['assetCount']) + " assets.");
	} catch(exception) {
		new Notice("Failed to access album. " + describeException(exception));
	}

	if (!creds.immichAlbumKey) {
		new Notice("No album share key configured - media will be loaded with the API key.");
		return;
	}

	// If there is an item in the album, also test access to the first asset to verify that the album key is correct.
	// Immich v3 no longer inlines the assets in the album response, so look them up separately when needed.
	let firstAsset: ImmichAsset | null = null;
	if (album) {
		try {
			const assets = await fetchAlbumAssets(creds, album);
			firstAsset = assets[0] ?? null;
			if (assets.length === 0) {
				new Notice("Album is empty - skipping the album share key check.");
			}
		} catch (exception) {
			new Notice("Failed to list album assets. " + describeException(exception));
		}
	}
	if (firstAsset) {
		const url3 = new URL(creds.immichUrl + '/api/assets/' + firstAsset.id +
			'/thumbnail?size=thumbnail&key=' + encodeURIComponent(creds.immichAlbumKey));
		try {
			await immichRequest({
				url: url3.toString(),
				headers: apiHeaders(creds)
			}, 'reading an asset thumbnail', 'share-key');
			new Notice("Asset access successful - album key is correct.");
		} catch(exception) {
			new Notice("Failed to access " + withoutQuery(url3.toString()) + ". " + describeException(exception) +
				" This may also indicate an issue with the album share key.");
		}
	}
}

interface SearchPage {
	assets: ImmichAsset[];
	// The next page to request, or 0 when there is none.
	nextPage: number;
}

// Both search endpoints answer with the same paginated `assets` envelope.
function parseSearchPage(json: unknown, page: number): SearchPage {
	const searchAssets = asObject(asObject(json)['assets']);
	const rawItems = searchAssets['items'];
	const items = Array.isArray(rawItems) ? rawItems : [];
	const nextPage = Number(searchAssets['nextPage']);
	return {
		assets: items.map(entry => toImmichAsset(asObject(entry))),
		// Defensive: a server that keeps handing back the same page, or a next
		// page alongside no items, would otherwise be paged through forever.
		nextPage: items.length > 0 && Number.isFinite(nextPage) && nextPage > page ? nextPage : 0
	};
}

// The date pickers produce plain YYYY-MM-DD days; widen them to the whole day.
function dateRangeBody(dateFrom: string, dateTo: string): Record<string, string> {
	const body: Record<string, string> = {};
	if (dateFrom) body['takenAfter'] = dateFrom + 'T00:00:00.000Z';
	if (dateTo) body['takenBefore'] = dateTo + 'T23:59:59.999Z';
	return body;
}

// Matched against the local capture date, which is what the picker shows.
function inDateRange(asset: ImmichAsset, dateFrom: string, dateTo: string): boolean {
	if (!dateFrom && !dateTo) return true;
	const day = asset.taken.slice(0, 10);
	if (!day) return false;
	return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
}

// Immich v3 removed the `assets` array from the album response, so the assets
// have to be fetched separately via the search API. Older servers still inline
// them, so use those when present to avoid an extra round trip.
async function fetchAlbumAssets(creds: ImmichCredentials, album: Record<string, unknown>): Promise<ImmichAsset[]> {
	const inlined = album['assets'];
	if (Array.isArray(inlined)) {
		return inlined.map(entry => toImmichAsset(asObject(entry)));
	}

	const url = new URL(creds.immichUrl + '/api/search/metadata');
	const order = album['order'] === 'asc' ? 'asc' : 'desc';
	const pageSize = 1000; // Maximum permitted by the search API.
	const assets: ImmichAsset[] = [];
	let page = 1;

	// The search API is paginated and reports the next page to request, if any.
	while (page > 0) {
		const result = await immichRequest({
			url: url.toString(),
			method: 'POST',
			headers: { ...apiHeaders(creds), 'Content-Type': 'application/json' },
			body: JSON.stringify({
				albumIds: [creds.immichAlbum],
				order: order,
				page: page,
				size: pageSize,
				// Supplies the city/country the picker's search matches on.
				withExif: true
			})
		}, 'listing the album\'s assets');

		const parsed = parseSearchPage(result.json, page);
		assets.push(...parsed.assets);
		page = parsed.nextPage;
	}

	return assets;
}

// Without an album the whole library is browsed. That can be far too large to
// hold in memory up front, so it is paged in as the picker scrolls.
const LIBRARY_PAGE_SIZE = 250;

async function searchLibrary(
	creds: ImmichCredentials, page: number, size: number, dateFrom: string, dateTo: string
): Promise<SearchPage> {
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) throw new Error(urlProblem);

	const result = await immichRequest({
		url: new URL(creds.immichUrl + '/api/search/metadata').toString(),
		method: 'POST',
		headers: { ...apiHeaders(creds), 'Content-Type': 'application/json' },
		body: JSON.stringify({
			order: 'desc',
			page: page,
			size: size,
			withExif: true,
			...dateRangeBody(dateFrom, dateTo)
		})
	}, 'searching the library');

	return parseSearchPage(result.json, page);
}

// Immich's smart search is CLIP-based: it matches on what a photo depicts
// rather than on its filename, so it has to run server-side. Results come back
// ranked by relevance, so only the first page is worth taking.
const SMART_SEARCH_LIMIT = 250;

async function smartSearch(
	creds: ImmichCredentials, query: string, type: string, dateFrom: string, dateTo: string
): Promise<ImmichAsset[]> {
	// Same guard as the album fetch: never build a request - or send the API
	// key - from a URL that is not a plain http(s) origin.
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) throw new Error(urlProblem);

	const body: Record<string, unknown> = {
		query: query,
		size: SMART_SEARCH_LIMIT,
		page: 1,
		withExif: true,
		...dateRangeBody(dateFrom, dateTo)
	};
	if (creds.immichAlbum) {
		body['albumIds'] = [creds.immichAlbum];
	}
	if (type !== 'ALL') {
		body['type'] = type;
	}

	const result = await immichRequest({
		url: new URL(creds.immichUrl + '/api/search/smart').toString(),
		method: 'POST',
		headers: { ...apiHeaders(creds), 'Content-Type': 'application/json' },
		body: JSON.stringify(body)
	}, 'running a smart search');

	return parseSearchPage(result.json, 1).assets;
}

async function refreshCacheFromImmich(creds: ImmichCredentials, silent=true) {
	// A missing secret usually means the keychain entry was deleted or renamed,
	// which is worth saying plainly rather than sending an unauthenticated call.
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) {
		throw new Error(urlProblem);
	}
	if (!creds.immichAlbum || !creds.immichApiKey) {
		throw new Error('Immich URL, album ID, and API key must all be configured in the plugin settings.');
	}

	const url = new URL(creds.immichUrl + '/api/albums/' + creds.immichAlbum);
	const result = await immichRequest({
		url: url.toString(),
		headers: apiHeaders(creds)
	}, 'loading the album');

	const album = asObject(result.json);
	const assets = await fetchAlbumAssets(creds, album);

	cachedResult = {
		albumName: asText(album['albumName']),
		assets: assets,
		fingerprint: credentialsFingerprint(creds)
	};

	if(!silent) {
		new Notice('Immich album cache completed for album \'' + cachedResult.albumName + '\'. Found ' + assets.length + ' assets.');
	}
}

// ---------------------------------------------------------------------------
// Links back to Immich: full URLs and `immich` code blocks
// ---------------------------------------------------------------------------

interface AssetEntry {
	id: string;
	type: string;
}

// Asset IDs are UUIDs. Anything else in a code block is ignored rather than
// spliced into a URL.
const ASSET_ID = /^[0-9a-f-]+$/i;

function parseImmichBlock(source: string): AssetEntry[] {
	return source.trim().split('\n')
		.map(line => line.trim())
		.filter(line => line.length > 0)
		.map(line => {
			const [id, type] = line.split(/\s+/);
			return {id, type: (type || 'IMAGE').toUpperCase() === 'VIDEO' ? 'VIDEO' : 'IMAGE'};
		})
		.filter(entry => ASSET_ID.test(entry.id));
}

function buildCodeblock(entries: AssetEntry[]): string {
	const lines = entries.map(entry => entry.id + ' ' + entry.type).join('\n');
	return '```immich\n' + lines + '\n```';
}

// A hot link back to Immich, with the credential in the URL.
function assetUrlText(creds: ImmichCredentials, entry: AssetEntry): string {
	const url = creds.immichUrl + '/api/assets/' + entry.id;
	// Escaped rather than trusted: both halves come from settings the user
	// pasted into, and the result is written into a note where a stray quote
	// would add attributes to the <video> tag and a stray bracket would end
	// the markdown link early.
	const auth = mediaAuthQuery(creds);
	if (entry.type === 'VIDEO') {
		return '<video src="' + escapeAttribute(url + '/video/playback?' + auth) + '" controls></video>';
	}
	// Angle brackets keep any parenthesis in the URL inside the link.
	return '![](<' + url + '/thumbnail?size=preview&' + auth + '>)';
}

// The text inserted into a note for a set of assets, per the link format.
// Several assets in one code block render as a slider.
function linkTextForEntries(creds: ImmichCredentials, format: LinkFormat, entries: AssetEntry[]): string {
	if (entries.length === 0) return '';
	if (format === 'codeblock') {
		return buildCodeblock(entries) + '\n';
	}
	return entries.map(entry => assetUrlText(creds, entry) + '\n').join('');
}

// Converts every full Immich asset URL in a note into an immich code block.
// Matches any host, and either credential, so it still works after the
// configured URL or keys have changed.
function urlsToCodeblocks(content: string): string {
	content = content.replace(
		/!\[[^\]]*\]\(<?https?:\/\/[^\s<>()]*?\/api\/assets\/([0-9a-f-]+)\/thumbnail\?[^\s<>()]*>?\)/gi,
		(_match: string, id: string) => buildCodeblock([{id, type: 'IMAGE'}])
	);
	content = content.replace(
		/<video\s+src="https?:\/\/[^"]*?\/api\/assets\/([0-9a-f-]+)\/video\/playback\?[^"]*"\s*controls\s*><\/video>/gi,
		(_match: string, id: string) => buildCodeblock([{id, type: 'VIDEO'}])
	);
	return content;
}

// Converts every immich code block in a note into full URLs, using the current
// settings.
function codeblocksToUrls(content: string, creds: ImmichCredentials): string {
	return content.replace(
		/```immich\n([\s\S]*?)```/g,
		(_match: string, blockContent: string) => parseImmichBlock(blockContent)
			.map(entry => assetUrlText(creds, entry))
			.join('\n')
	);
}

function addOpenButton(container: HTMLElement, url: string) {
	const button = container.createEl('a', {cls: 'immich-open-btn'});
	button.href = url;
	button.target = '_blank';
	button.rel = 'noopener';
	button.title = 'Open in Immich';
	// External link icon.
	button.createSvg('svg', {attr: {viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'}}, svg => {
		svg.createSvg('line', {attr: {x1: '7', y1: '17', x2: '17', y2: '7'}});
		svg.createSvg('polyline', {attr: {points: '7 7 17 7 17 17'}});
	});
}

function renderMedia(parent: HTMLElement, entry: AssetEntry, creds: ImmichCredentials) {
	const base = creds.immichUrl + '/api/assets/' + entry.id;
	const auth = renderAuthQuery(creds);
	if (entry.type === 'VIDEO') {
		const video = parent.createEl('video', {cls: 'immich-embed-video'});
		video.src = base + '/video/playback?' + auth;
		video.controls = true;
	} else {
		const img = parent.createEl('img', {cls: 'immich-embed-img', attr: {loading: 'lazy', alt: ''}});
		img.src = base + '/thumbnail?size=preview&' + auth;
	}
	addOpenButton(parent, creds.immichUrl + '/photos/' + entry.id);
}

function renderSingleEmbed(el: HTMLElement, entry: AssetEntry, creds: ImmichCredentials) {
	renderMedia(el.createDiv({cls: 'immich-embed-wrapper'}), entry, creds);
}

function renderSlider(el: HTMLElement, entries: AssetEntry[], creds: ImmichCredentials) {
	const container = el.createDiv({cls: 'immich-slider'});
	let current = 0;

	const track = container.createDiv({cls: 'immich-slider-track'});
	const slides = entries.map((entry, i) => {
		const slide = track.createDiv({cls: 'immich-slide' + (i === 0 ? ' immich-slide-active' : '')});
		renderMedia(slide, entry, creds);
		return slide;
	});

	const controls = container.createDiv({cls: 'immich-slider-controls'});
	const prev = controls.createEl('button', {cls: 'immich-slider-btn', text: '‹', attr: {'aria-label': 'Previous'}});
	const dotsEl = controls.createDiv({cls: 'immich-slider-dots'});
	const next = controls.createEl('button', {cls: 'immich-slider-btn', text: '›', attr: {'aria-label': 'Next'}});
	const counter = controls.createDiv({cls: 'immich-slider-counter'});
	counter.setText('1 / ' + entries.length);

	const goTo = (index: number) => {
		slides[current].removeClass('immich-slide-active');
		dots[current].removeClass('immich-dot-active');
		current = (index + entries.length) % entries.length;
		slides[current].addClass('immich-slide-active');
		dots[current].addClass('immich-dot-active');
		counter.setText((current + 1) + ' / ' + entries.length);
	};

	const dots = entries.map((_entry, i) => {
		const dot = dotsEl.createDiv({cls: 'immich-dot' + (i === 0 ? ' immich-dot-active' : '')});
		dot.onclick = () => goTo(i);
		return dot;
	});

	prev.onclick = () => goTo(current - 1);
	next.onclick = () => goTo(current + 1);
}

function renderImmichBlock(source: string, el: HTMLElement, creds: ImmichCredentials) {
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) {
		el.createEl('em', {text: 'Immich: ' + urlProblem});
		return;
	}
	const entries = parseImmichBlock(source);
	if (entries.length === 0) {
		el.createEl('em', {text: 'No Immich assets specified.'});
	} else if (entries.length === 1) {
		renderSingleEmbed(el, entries[0], creds);
	} else {
		renderSlider(el, entries, creds);
	}
}

export default class ObsidianImmich extends Plugin {
	settings: PluginSettings;

	async onload() {
		await this.loadSettings();

		// Code blocks hold only asset IDs; the server URL and credentials are
		// resolved now, so changing them in settings updates every note.
		this.registerMarkdownCodeBlockProcessor('immich', (source, el) => {
			renderImmichBlock(source, el, this.credentials());
		});

		this.addCommand({
			id: 'insert-from-immich',
			name: 'Insert from Immich',
			// The source note's path drives Obsidian's per-folder attachment
			// settings and the relative links generated for downloaded files.
			editorCallback: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo) => {
				const sourcePath = ctx?.file?.path ?? '';
				new ImageSelectorModal(this.app, editor, sourcePath, this.credentials(), this.settings).open();
			}
		});

		this.addCommand({
			id: 'force-refresh-album-cache',
			name: 'Refresh album cache',
			callback: () => {
				if (!this.settings.immichAlbum.trim()) {
					new Notice('No Immich album is configured - the picker browses the library directly, so there is no cache to refresh.');
					return;
				}
				new Notice('Refreshing immich cache.');
				refreshCacheFromImmich(this.credentials(), false).catch((error) => {
					new Notice('Failed to refresh the immich album cache. ' + describeException(error));
				});
			}
		});

		this.addCommand({
			id: 'convert-to-codeblocks',
			name: 'Convert note: Immich URLs to code blocks',
			editorCallback: (editor: Editor) => {
				const before = editor.getValue();
				const after = urlsToCodeblocks(before);
				if (after !== before) {
					editor.setValue(after);
					new Notice('Converted Immich URLs to code blocks.');
				} else {
					new Notice('No Immich URLs found in this note.');
				}
			}
		});

		this.addCommand({
			id: 'convert-to-urls',
			name: 'Convert note: Immich code blocks to URLs',
			editorCallback: (editor: Editor) => {
				const creds = this.credentials();
				const urlProblem = immichUrlProblem(creds.immichUrl);
				if (urlProblem) {
					new Notice(urlProblem);
					return;
				}
				const before = editor.getValue();
				const after = codeblocksToUrls(before, creds);
				if (after !== before) {
					editor.setValue(after);
					new Notice('Converted code blocks to Immich URLs.');
				} else {
					new Notice('No Immich code blocks found in this note.');
				}
			}
		});

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.addSettingTab(new SettingTab(this.app, this));

		// Nudge users upgrading from a version that kept credentials in
		// data.json. The migration itself is not run without their say-so.
		if (hasLegacyPlaintextSecrets(this.settings)) {
			new Notice(
				'Immich: your API key and album share key are still stored in plaintext. ' +
				'Open the Immich plugin settings to move them into Obsidian\'s keychain.',
				15000
			);
		}
	}

	onunload() {
	}

	// Resolved fresh on each use so that editing a secret in the keychain takes
	// effect without reloading the plugin.
	credentials(): ImmichCredentials {
		return resolveCredentials(this.app, this.settings);
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, asObject(await this.loadData()));
		this.settings.immichUrl = normalizeImmichUrl(this.settings.immichUrl);
		this.settings.immichAlbum = (this.settings.immichAlbum ?? '').trim();
		// Versions 2.x of this fork used insertMode for the link format
		// ('codeblock' | 'url'); both of those were links back to Immich.
		const legacyMode = this.settings.insertMode as string;
		if (legacyMode === 'codeblock' || legacyMode === 'url') {
			this.settings.linkFormat = legacyMode;
			this.settings.insertMode = 'link';
		} else if (legacyMode !== 'link' && legacyMode !== 'download') {
			this.settings.insertMode = DEFAULT_SETTINGS.insertMode;
		}
		if (this.settings.linkFormat !== 'codeblock' && this.settings.linkFormat !== 'url') {
			this.settings.linkFormat = DEFAULT_SETTINGS.linkFormat;
		}
		// data.json is user-editable, so the numeric settings are re-clamped
		// rather than trusted.
		this.settings.maxEdge = clamp(Number(this.settings.maxEdge), 256, 8192, DEFAULT_SETTINGS.maxEdge);
		this.settings.jpegQuality = clamp(Number(this.settings.jpegQuality), 0.3, 1, DEFAULT_SETTINGS.jpegQuality);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// Moves the pre-0.4.0 plaintext credentials into the keychain and removes
	// them from data.json. Only invoked from the settings tab, on request.
	async migrateLegacySecrets() {
		const migrated: string[] = [];

		if (this.settings.immichApiKey) {
			const id = this.settings.immichApiKeySecret || availableSecretId(this.app, API_KEY_SECRET_ID);
			this.app.secretStorage.setSecret(id, this.settings.immichApiKey);
			this.settings.immichApiKeySecret = id;
			migrated.push(id);
		}
		if (this.settings.immichAlbumKey) {
			const id = this.settings.immichAlbumKeySecret || availableSecretId(this.app, ALBUM_KEY_SECRET_ID);
			this.app.secretStorage.setSecret(id, this.settings.immichAlbumKey);
			this.settings.immichAlbumKeySecret = id;
			migrated.push(id);
		}

		// Only drop the plaintext copies once the keychain writes have gone
		// through, so a failure above can never lose the user's credentials.
		delete this.settings.immichApiKey;
		delete this.settings.immichAlbumKey;
		await this.saveSettings();

		return migrated;
	}
}

// ---------------------------------------------------------------------------
// Downloading assets into the vault
// ---------------------------------------------------------------------------

// requestUrl does not guarantee header name casing across platforms.
function headerValue(headers: Record<string, string>, name: string): string {
	const wanted = name.toLowerCase();
	for (const key of Object.keys(headers ?? {})) {
		if (key.toLowerCase() === wanted) return headers[key] ?? '';
	}
	return '';
}

const MIME_EXTENSIONS: Record<string, string> = {
	'image/jpeg': 'jpg',
	'image/jpg': 'jpg',
	'image/png': 'png',
	'image/webp': 'webp',
	'image/avif': 'avif',
	'image/gif': 'gif',
	'image/bmp': 'bmp',
	'image/svg+xml': 'svg',
	'image/heic': 'heic',
	'image/heif': 'heif',
	'image/tiff': 'tiff',
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'video/quicktime': 'mov',
	'video/x-matroska': 'mkv'
};

// What Obsidian will actually render in a note. Anything else embeds as a
// broken image box, so it gets linked rather than embedded.
const RENDERABLE_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'avif']);
const RENDERABLE_VIDEO_EXTENSIONS = new Set(['mp4', 'webm', 'ogv', 'mov', 'mkv']);

// Re-encoding these is a downgrade rather than a saving: it would flatten an
// animation, or rasterise a vector.
const NEVER_REENCODE = new Set(['gif', 'svg']);

function splitFileName(name: string): {stem: string, ext: string} {
	const clean = (name ?? '').trim();
	const dot = clean.lastIndexOf('.');
	if (dot <= 0 || dot === clean.length - 1) return {stem: clean, ext: ''};
	return {stem: clean.slice(0, dot), ext: clean.slice(dot + 1).toLowerCase()};
}

function sanitizeFileStem(stem: string): string {
	const cleaned = (stem || 'photo')
		// Characters that are illegal in a filename on some platform, or that
		// would confuse Obsidian's own link parser.
		.replace(/[\\/:*?"<>|#^[\]]/g, '')
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	return (cleaned || 'photo').slice(0, 48);
}

function mimeExtension(contentType: string): string {
	const base = (contentType || '').split(';')[0].trim().toLowerCase();
	return MIME_EXTENSIONS[base] ?? '';
}

// A rendition's format is whatever the server chose, so the response wins. An
// original's format is whatever was uploaded, and the filename is the most
// reliable record of that - the body is served as octet-stream either way.
function extensionForDownload(asset: ImmichAsset, contentType: string, size: RenditionSize): string {
	if (asset.type === 'VIDEO') {
		return mimeExtension(contentType) || splitFileName(asset.fileName).ext || 'mp4';
	}
	if (size !== 'original') {
		return mimeExtension(contentType) || 'jpg';
	}

	const named = splitFileName(asset.fileName).ext;
	if (/^[a-z0-9]{1,5}$/.test(named)) return named;

	const fromAsset = mimeExtension(asset.mimeType);
	if (fromAsset) return fromAsset;

	const fromResponse = mimeExtension(contentType);
	if (fromResponse) return fromResponse;

	// Last resort: derive something from the subtype, e.g. image/x-canon-cr2.
	const subtype = (contentType || '').split(';')[0].split('/')[1] ?? '';
	const guess = subtype.replace(/^x-/, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
	return guess ? guess.slice(0, 5) : 'bin';
}

function isRenderable(asset: ImmichAsset, ext: string): boolean {
	return asset.type === 'VIDEO'
		? RENDERABLE_VIDEO_EXTENSIONS.has(ext)
		: RENDERABLE_IMAGE_EXTENSIONS.has(ext);
}

// The asset id is embedded so that a later insert of the same photo can find
// the existing copy without the plugin having to persist any index.
function downloadFileName(asset: ImmichAsset, ext: string): string {
	const stem = sanitizeFileStem(splitFileName(asset.fileName).stem);
	return 'immich-' + asset.id.slice(0, 8) + '-' + stem + '.' + ext;
}

// The request also carries the API key header. Without a share key that is
// what authenticates it; with one, Immich applies the share link's permissions.
function assetMediaUrl(creds: ImmichCredentials, asset: ImmichAsset, size: RenditionSize): string {
	const base = creds.immichUrl + '/api/assets/' + asset.id;
	const query = usesShareKey(creds) ? '?key=' + encodeURIComponent(creds.immichAlbumKey) : '';
	if (asset.type === 'VIDEO') {
		return base + '/video/playback' + query;
	}
	if (size === 'original') {
		return base + '/original' + query;
	}
	return base + '/thumbnail?size=' + size + (query ? '&' + query.slice(1) : '');
}

// 'original' and 'fullsize' both end up at the download endpoint, which the
// share link may not permit even when viewing thumbnails works.
function authKindForSize(creds: ImmichCredentials, size: RenditionSize): AuthKind {
	if (!usesShareKey(creds)) return 'api-key';
	return size === 'original' || size === 'fullsize' ? 'share-key-download' : 'share-key';
}

interface FetchedAsset {
	data: ArrayBuffer;
	contentType: string;
	sizeUsed: RenditionSize;
}

async function fetchAssetBytes(creds: ImmichCredentials, asset: ImmichAsset, size: RenditionSize): Promise<FetchedAsset> {
	const urlProblem = immichUrlProblem(creds.immichUrl);
	if (urlProblem) throw new Error(urlProblem);

	const attempt = async (which: RenditionSize): Promise<FetchedAsset> => {
		const result = await immichRequest({
			url: assetMediaUrl(creds, asset, which),
			headers: apiHeaders(creds)
		}, 'downloading ' + (asset.fileName || 'an asset'), authKindForSize(creds, which));
		return {
			data: result.arrayBuffer,
			contentType: headerValue(result.headers, 'content-type'),
			sizeUsed: which
		};
	};

	try {
		return await attempt(size);
	} catch (error) {
		// A share link without download permission can serve previews but not
		// originals, so fall back rather than failing the whole import.
		const denied = /\(40[13]\)/.test(describeException(error));
		if (denied && asset.type !== 'VIDEO' && (size === 'original' || size === 'fullsize')) {
			return await attempt('preview');
		}
		throw error;
	}
}

// ---- client-side re-encode ------------------------------------------------

function scaledDimensions(width: number, height: number, maxEdge: number): {width: number, height: number} {
	const longest = Math.max(width, height);
	if (maxEdge <= 0 || longest <= maxEdge) return {width, height};
	const scale = maxEdge / longest;
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale))
	};
}

function canvasToArrayBuffer(canvas: HTMLCanvasElement, quality: number): Promise<ArrayBuffer | null> {
	return new Promise(resolve => {
		canvas.toBlob(blob => {
			if (!blob) {
				resolve(null);
				return;
			}
			blob.arrayBuffer().then(resolve).catch(() => resolve(null));
		}, 'image/jpeg', quality);
	});
}

// Returns null whenever re-encoding is impossible or pointless, in which case
// the caller keeps the bytes it already has. HEIC lands here: the browser
// cannot decode it, so this is not the place that rescues it - see the
// rendition fallback in AssetImporter.
async function reencodeImage(
	data: ArrayBuffer, contentType: string, ext: string, maxEdge: number, quality: number
): Promise<{data: ArrayBuffer, ext: string} | null> {
	if (NEVER_REENCODE.has(ext)) return null;

	let bitmap: ImageBitmap | null = null;
	try {
		const blob = new Blob([data], {type: contentType || 'image/jpeg'});
		// Bake in the EXIF rotation: re-encoding drops the metadata, so an
		// unrotated bitmap would be permanently sideways.
		// Cast: 'from-image' postdates the DOM lib this project compiles against,
		// but it is what Chromium implements and what Obsidian runs on.
		bitmap = await createImageBitmap(blob, {imageOrientation: 'from-image'} as unknown as ImageBitmapOptions);

		const target = scaledDimensions(bitmap.width, bitmap.height, maxEdge);
		// Nothing to shrink and nothing to squeeze - leave the original alone.
		if (target.width === bitmap.width && target.height === bitmap.height && quality >= 1) {
			return null;
		}

		const canvas = document.createElement('canvas');
		canvas.width = target.width;
		canvas.height = target.height;
		const ctx = canvas.getContext('2d');
		if (!ctx) return null;
		ctx.drawImage(bitmap, 0, 0, target.width, target.height);

		const encoded = await canvasToArrayBuffer(canvas, quality);
		return encoded ? {data: encoded, ext: 'jpg'} : null;
	} catch (error) {
		console.error('[Immich] Could not re-encode image, keeping the original bytes:', error);
		return null;
	} finally {
		// Large bitmaps are held outside the JS heap; twenty of them will
		// exhaust a phone before the collector notices.
		bitmap?.close?.();
	}
}

// ---- writing into the vault ----------------------------------------------

interface AttachmentTarget {
	path: string;
	existing: TFile | null;
}

// getAvailablePathForAttachment resolves the user's attachment folder, creates
// it, and dedupes the name. A deduped name means a file of the desired name is
// already there - and since the name carries the asset id, that file is this
// asset.
async function resolveAttachmentTarget(
	app: App, desiredName: string, sourcePath: string, reuse: boolean
): Promise<AttachmentTarget> {
	const available = normalizePath(await app.fileManager.getAvailablePathForAttachment(desiredName, sourcePath));
	const slash = available.lastIndexOf('/');
	const dir = slash === -1 ? '' : available.slice(0, slash);
	const chosenName = slash === -1 ? available : available.slice(slash + 1);

	// With reuse off, always take the deduped path Obsidian offered rather than
	// adopting the file that is already there.
	if (!reuse || chosenName === desiredName) {
		return {path: available, existing: null};
	}

	const desiredPath = normalizePath(dir ? dir + '/' + desiredName : desiredName);
	const existing = app.vault.getFileByPath(desiredPath);
	return existing ? {path: desiredPath, existing} : {path: available, existing: null};
}

async function writeAttachment(app: App, path: string, data: ArrayBuffer): Promise<TFile> {
	return app.vault.createBinary(path, data);
}

function embedMarkdown(app: App, file: TFile, sourcePath: string, embed: boolean): string {
	// generateMarkdownLink honours the user's wikilink/markdown and relative
	// path preferences; it has no embed flag, hence the manual '!'.
	const link = app.fileManager.generateMarkdownLink(file, sourcePath);
	return (embed ? '!' : '') + link + '\n';
}

// ---- the importer ---------------------------------------------------------

interface ImportOptions {
	size: RenditionSize;
	reencode: boolean;
	maxEdge: number;
	quality: number;
	reuseExisting: boolean;
	renditionFallback: boolean;
	downloadVideos: boolean;
}

interface ImportProgress {
	index: number;
	total: number;
	asset: ImmichAsset;
}

interface ImportResult {
	markdown: string;
	failed: number;
	downloaded: number;
	reused: number;
	cancelled: boolean;
	notes: string[];
}

interface ImportedAsset {
	markdown: string;
	downloaded: boolean;
}

// Stop trying after this many failures in a row: a wrong share key or a missing
// permission fails every asset, and there is no sense working through twenty of
// them to discover that.
const CONSECUTIVE_FAILURE_LIMIT = 3;

class AssetImporter {
	private app: App;
	private creds: ImmichCredentials;
	private sourcePath: string;
	private options: ImportOptions;
	private done = new Map<string, {file: TFile, embed: boolean}>();
	private cancelled = false;
	private createdFiles: TFile[] = [];

	private firstError = '';
	private downgraded = 0;
	private fellBackToRendition = 0;
	private savedUnrenderable = 0;

	constructor(app: App, creds: ImmichCredentials, sourcePath: string, options: ImportOptions) {
		this.app = app;
		this.creds = creds;
		this.sourcePath = sourcePath;
		this.options = options;
	}

	cancel() {
		this.cancelled = true;
	}

	// Predicts the saved name without a request, so an asset already in the
	// vault can be reused before anything is downloaded. A wrong guess only
	// costs a download that would otherwise have been skipped.
	private predictedFileName(asset: ImmichAsset): string {
		const ext = this.options.size === 'original'
			? (splitFileName(asset.fileName).ext || 'jpg')
			: (asset.type === 'VIDEO' ? 'mp4' : 'jpg');
		return downloadFileName(asset, ext);
	}

	private async importOne(asset: ImmichAsset): Promise<ImportedAsset> {
		const cached = this.done.get(asset.id);
		if (cached) {
			return {markdown: embedMarkdown(this.app, cached.file, this.sourcePath, cached.embed), downloaded: false};
		}

		if (this.options.reuseExisting) {
			const probe = await resolveAttachmentTarget(this.app, this.predictedFileName(asset), this.sourcePath, true);
			if (probe.existing) {
				const embed = isRenderable(asset, splitFileName(probe.existing.name).ext);
				this.done.set(asset.id, {file: probe.existing, embed});
				return {markdown: embedMarkdown(this.app, probe.existing, this.sourcePath, embed), downloaded: false};
			}
		}

		let fetched = await fetchAssetBytes(this.creds, asset, this.options.size);
		if (fetched.sizeUsed !== this.options.size) this.downgraded++;

		let ext = extensionForDownload(asset, fetched.contentType, fetched.sizeUsed);

		// HEIC and camera RAW cannot be shown by Obsidian, and cannot be decoded
		// by the browser either - but Immich will transcode them for us.
		if (!isRenderable(asset, ext) && asset.type !== 'VIDEO' && this.options.renditionFallback
			&& fetched.sizeUsed === 'original') {
			try {
				fetched = await fetchAssetBytes(this.creds, asset, 'fullsize');
				ext = extensionForDownload(asset, fetched.contentType, fetched.sizeUsed);
				this.fellBackToRendition++;
			} catch (error) {
				console.error('[Immich] Could not fetch a displayable rendition:', error);
			}
		}

		let data = fetched.data;
		if (this.options.reencode && asset.type !== 'VIDEO' && isRenderable(asset, ext)) {
			const reencoded = await reencodeImage(
				data, fetched.contentType, ext, this.options.maxEdge, this.options.quality
			);
			if (reencoded) {
				data = reencoded.data;
				ext = reencoded.ext;
			}
		}

		const embed = isRenderable(asset, ext);
		if (!embed) this.savedUnrenderable++;

		const target = await resolveAttachmentTarget(
			this.app, downloadFileName(asset, ext), this.sourcePath, this.options.reuseExisting
		);
		const downloaded = target.existing === null;
		const file = target.existing ?? await writeAttachment(this.app, target.path, data);
		if (downloaded) this.createdFiles.push(file);
		this.done.set(asset.id, {file, embed});
		return {markdown: embedMarkdown(this.app, file, this.sourcePath, embed), downloaded};
	}

	private async cancelledResult(failed: number, downloaded: number, reused: number): Promise<ImportResult> {
		const failedRemovals: string[] = [];
		for (const file of this.createdFiles) {
			try {
				await this.app.vault.delete(file, true);
			} catch (error) {
				console.error('[Immich] Failed to remove cancelled download ' + file.path + ':', error);
				failedRemovals.push(file.path);
			}
		}
		this.createdFiles = [];
		const notes = failedRemovals.length === 0
			? []
			: ['Could not remove ' + failedRemovals.length +
				(failedRemovals.length === 1 ? ' cancelled download: ' : ' cancelled downloads: ') +
				failedRemovals.join(', ') + '.'];
		return {markdown: '', failed, downloaded, reused, cancelled: true, notes};
	}

	async importAll(
		assets: ImmichAsset[],
		onProgress: (progress: ImportProgress) => void,
		linkTextFor: (asset: ImmichAsset) => string
	): Promise<ImportResult> {
		const parts: string[] = [];
		let failed = 0;
		let downloaded = 0;
		let reused = 0;
		let consecutive = 0;
		let givenUp = false;

		for (let i = 0; i < assets.length; i++) {
			if (this.cancelled) {
				return this.cancelledResult(failed, downloaded, reused);
			}

			const asset = assets[i];
			onProgress({index: i + 1, total: assets.length, asset});

			// Videos are linked unless the user opted in; they are far larger
			// than photos and cannot be shrunk client-side.
			if (asset.type === 'VIDEO' && !this.options.downloadVideos) {
				parts.push(linkTextFor(asset));
				continue;
			}
			if (givenUp) {
				parts.push(linkTextFor(asset));
				continue;
			}

			try {
				const imported = await this.importOne(asset);
				if (this.cancelled) {
					return this.cancelledResult(failed, downloaded, reused);
				}
				parts.push(imported.markdown);
				if (imported.downloaded) downloaded++; else reused++;
				consecutive = 0;
			} catch (error) {
				console.error('[Immich] Failed to download ' + asset.fileName + ':', error);
				// Without the underlying reason the summary is unactionable.
				if (!this.firstError) this.firstError = describeException(error);
				// A working hot link in the right position beats a gap.
				parts.push(linkTextFor(asset));
				failed++;
				consecutive++;
				if (consecutive >= CONSECUTIVE_FAILURE_LIMIT) {
					givenUp = true;
					console.error('[Immich] Too many consecutive download failures; linking the rest.');
				}
			}
		}

		const notes: string[] = [];
		if (failed > 0) {
			notes.push(failed + (failed === 1 ? ' item' : ' items') + ' could not be downloaded and ' +
				(failed === 1 ? 'was' : 'were') + ' inserted as links.');
		}
		if (this.firstError) notes.push('First failure: ' + this.firstError);
		if (this.downgraded > 0) {
			notes.push(this.downgraded + ' could not be fetched at the requested size and used the medium rendition.');
		}
		if (this.fellBackToRendition > 0) {
			notes.push(this.fellBackToRendition + ' original' + (this.fellBackToRendition === 1 ? '' : 's') +
				' could not be displayed by Obsidian and ' + (this.fellBackToRendition === 1 ? 'was' : 'were') +
				' saved as a rendered image instead.');
		}
		if (this.savedUnrenderable > 0) {
			notes.push(this.savedUnrenderable + ' file' + (this.savedUnrenderable === 1 ? '' : 's') +
				' cannot be displayed by Obsidian and ' + (this.savedUnrenderable === 1 ? 'was' : 'were') +
				' inserted as a link rather than an embed.');
		}

		if (this.cancelled) {
			return this.cancelledResult(failed, downloaded, reused);
		}
		return {markdown: parts.join(''), failed, downloaded, reused, cancelled: false, notes};
	}
}

// ---- the video prompt -----------------------------------------------------

type VideoChoice = 'download' | 'link' | 'cancel';

// Hand-rolled rather than ConfirmationModal, which needs Obsidian 1.13 while
// this plugin supports 1.11.4.
class VideoPromptModal extends Modal {
	private count: number;
	private resolve: (choice: VideoChoice) => void;
	private settled = false;

	constructor(app: App, count: number, resolve: (choice: VideoChoice) => void) {
		super(app);
		this.count = count;
		this.resolve = resolve;
	}

	private settle(choice: VideoChoice) {
		if (this.settled) return;
		this.settled = true;
		this.resolve(choice);
	}

	onOpen() {
		const {contentEl, titleEl} = this;
		titleEl.setText('Download videos too?');
		contentEl.createEl('p', {
			text: 'Your selection includes ' + this.count + (this.count === 1 ? ' video' : ' videos') +
				'. Videos are saved at full size and can be very large - they cannot be shrunk the way ' +
				'photos can. Photos in this selection will be downloaded either way.'
		});

		new Setting(contentEl)
			.addButton(button => button
				.setButtonText('Link videos')
				.onClick(() => {
					this.settle('link');
					this.close();
				}))
			.addButton(button => button
				.setCta()
				.setButtonText('Download videos')
				.onClick(() => {
					this.settle('download');
					this.close();
				}))
			.addButton(button => button
				.setButtonText('Cancel')
				.onClick(() => {
					this.settle('cancel');
					this.close();
				}));
	}

	onClose() {
		// Covers Escape and clicking outside, so the promise always resolves.
		this.settle('cancel');
		this.contentEl.empty();
	}
}

function askAboutVideos(app: App, count: number): Promise<VideoChoice> {
	return new Promise(resolve => new VideoPromptModal(app, count, resolve).open());
}

type TypeFilter = 'ALL' | 'IMAGE' | 'VIDEO';

// How many tiles to append per chunk. The grid renders incrementally so that a
// large album does not build thousands of elements before first paint; an
// IntersectionObserver on a sentinel at the end of the grid pulls the next
// chunk in as the user approaches it.
const RENDER_CHUNK = 60;

class ImageSelectorModal extends Modal {
	editor: Editor;
	creds: ImmichCredentials;
	sourcePath: string;
	settings: PluginSettings;

	private assets: ImmichAsset[] = [];
	private visible: ImmichAsset[] = [];
	// Every asset seen so far, by id - smart search results included, which in
	// library mode need not be among the pages loaded into `assets`.
	private known = new Map<string, ImmichAsset>();
	// Insertion order matters: assets are inserted in the order they were
	// picked, not the order they appear in the album.
	private selection: string[] = [];
	private query = '';
	private typeFilter: TypeFilter = 'ALL';
	private dateFrom = '';
	private dateTo = '';
	private rendered = 0;
	// Non-null once a smart search has run: its ranked results stand in for the
	// album until the query is edited again.
	private smartResults: ImmichAsset[] | null = null;
	private smartQuery = '';
	private searching = false;
	private smartSearchRequest = 0;

	// Library mode: no album is configured, so the whole library is paged in
	// from the server as the grid scrolls instead of being cached up front.
	private libraryMode = false;
	private libraryNextPage = 0;
	private libraryLoading = false;
	private libraryRequest = 0;
	// Consecutive pages in which the filter matched nothing. Paging stops
	// following an empty grid after a few, rather than walking the whole
	// library looking for a filename that is not there.
	private libraryEmptyPages = 0;

	private gridEl: HTMLElement | null = null;
	private sentinelEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private insertButtonEl: HTMLButtonElement | null = null;
	private searchEl: HTMLInputElement | null = null;
	private observer: IntersectionObserver | null = null;
	private searchDebounce: number | null = null;
	private modeEl: HTMLElement | null = null;
	private cancelButtonEl: HTMLButtonElement | null = null;
	// Per-insert override of settings.insertMode; deliberately not persisted.
	private insertMode: InsertMode = 'link';
	private importer: AssetImporter | null = null;
	private importing = false;

	constructor(app: App, editor: Editor, sourcePath: string, creds: ImmichCredentials, settings: PluginSettings) {
		super(app);
		this.editor = editor;
		this.sourcePath = sourcePath;
		this.creds = creds;
		this.settings = settings;
	}

	async onOpen() {
		const {contentEl, modalEl} = this;
		modalEl.addClass('obsidian-immich-modal');
		contentEl.addClass('obsidian-immich-picker');

		this.resetState();

		if (this.libraryMode) {
			await this.openLibrary(contentEl);
		} else {
			await this.openAlbum(contentEl);
		}
	}

	private async openAlbum(contentEl: HTMLElement) {
		const loading = contentEl.createDiv({cls: 'obsidian-immich-empty'});
		loading.setText('Loading album…');

		if (cachedResult == null || cachedResult.fingerprint !== credentialsFingerprint(this.creds)) {
			try {
				await refreshCacheFromImmich(this.creds);
			} catch (error) {
				loading.setText('Failed to load the immich album. ' + describeException(error));
				return;
			}
		}
		loading.remove();

		const cache = cachedResult;
		if (cache == null) return;
		// Drop anything the picker could not insert anyway, so that every count
		// it reports matches the number of tiles actually on screen.
		this.assets = cache.assets.filter(asset => this.isInsertable(asset));
		this.remember(this.assets);

		this.buildHeader(contentEl, cache.albumName || 'Immich album');

		if (this.assets.length === 0) {
			contentEl.createDiv({cls: 'obsidian-immich-empty'}).setText(
				'This album has no assets. Add some in immich, then refresh.'
			);
			return;
		}

		this.buildToolbar(contentEl);
		this.buildGrid(contentEl);
		this.buildFooter(contentEl);
		this.applyFilter();
	}

	private async openLibrary(contentEl: HTMLElement) {
		const urlProblem = immichUrlProblem(this.creds.immichUrl);
		if (urlProblem || !this.creds.immichApiKey) {
			contentEl.createDiv({cls: 'obsidian-immich-empty'}).setText(
				urlProblem ?? 'The Immich API key is not set. Configure it in the plugin settings.'
			);
			return;
		}

		this.buildHeader(contentEl, 'Immich library');
		this.buildToolbar(contentEl);
		this.buildGrid(contentEl);
		this.buildFooter(contentEl);
		this.applyFilter();
		await this.loadLibraryPage();
	}

	private resetState() {
		this.assets = [];
		this.known = new Map();
		this.selection = [];
		this.query = '';
		this.typeFilter = 'ALL';
		this.dateFrom = '';
		this.dateTo = '';
		this.rendered = 0;
		this.visible = [];
		this.smartResults = null;
		this.smartQuery = '';
		this.searching = false;
		this.smartSearchRequest++;
		this.libraryMode = !this.creds.immichAlbum;
		this.libraryNextPage = 1;
		this.libraryLoading = false;
		this.libraryRequest++;
		this.libraryEmptyPages = 0;
		this.insertMode = this.settings.insertMode;
		this.importing = false;
		this.importer = null;
	}

	private remember(assets: ImmichAsset[]) {
		for (const asset of assets) this.known.set(asset.id, asset);
	}

	// Starts the library listing over, e.g. after the date range changed - the
	// server applies it, so the pages already loaded no longer apply.
	private restartLibrary() {
		this.libraryRequest++;
		this.libraryLoading = false;
		this.libraryNextPage = 1;
		this.assets = [];
		this.applyFilter();
		void this.loadLibraryPage();
	}

	private async loadLibraryPage() {
		if (!this.libraryMode || this.libraryLoading || this.libraryNextPage <= 0) return;
		const request = ++this.libraryRequest;
		this.libraryLoading = true;
		this.updateStatus();
		try {
			const page = await searchLibrary(
				this.creds, this.libraryNextPage, LIBRARY_PAGE_SIZE, this.dateFrom, this.dateTo
			);
			if (request !== this.libraryRequest) return;
			const fresh = page.assets.filter(asset => this.isInsertable(asset) && !this.assets.some(a => a.id === asset.id));
			this.assets.push(...fresh);
			this.remember(fresh);
			this.libraryNextPage = page.nextPage;
		} catch (error) {
			if (request !== this.libraryRequest) return;
			console.error('[Immich] Library search failed:', error);
			new Notice('Failed to load the Immich library. ' + describeException(error));
			// Stop paging rather than retrying the same failure on every scroll.
			this.libraryNextPage = 0;
		} finally {
			if (request === this.libraryRequest) {
				this.libraryLoading = false;
				if (this.smartResults === null) {
					this.appendVisible();
				}
				this.updateStatus();
			}
		}
	}

	private buildHeader(parent: HTMLElement, title: string) {
		const header = parent.createDiv({cls: 'obsidian-immich-header'});
		const titles = header.createDiv({cls: 'obsidian-immich-titles'});
		titles.createDiv({cls: 'obsidian-immich-title'}).setText(title);
		this.statusEl = titles.createDiv({cls: 'obsidian-immich-subtitle'});

		const refresh = header.createEl('button', {cls: 'obsidian-immich-refresh'});
		refresh.setText('Refresh');
		refresh.setAttribute('aria-label', this.libraryMode ? 'Reload the library from immich' : 'Reload the album from immich');
		refresh.onclick = async () => {
			if (this.libraryMode) {
				this.restartLibrary();
				return;
			}
			refresh.disabled = true;
			refresh.setText('Refreshing…');
			try {
				await refreshCacheFromImmich(this.creds, false);
				this.onClose();
				await this.onOpen();
			} catch (error) {
				new Notice('Failed to refresh cache. ' + describeException(error));
				refresh.disabled = false;
				refresh.setText('Refresh');
			}
		};
	}

	private abandonSmartSearch() {
		this.smartSearchRequest++;
		this.searching = false;
		this.smartResults = null;
		this.smartQuery = '';
		this.query = this.searchEl?.value ?? this.query;
	}

	private buildToolbar(parent: HTMLElement) {
		const toolbar = parent.createDiv({cls: 'obsidian-immich-toolbar'});

		const search = toolbar.createEl('input', {
			cls: 'obsidian-immich-search',
			attr: {
				type: 'search',
				placeholder: this.libraryMode
					? 'Filter loaded items by name, place or date — press Enter to search by content'
					: 'Filter by name, place or date — press Enter to search by content',
				spellcheck: 'false'
			}
		});
		this.searchEl = search;
		search.addEventListener('input', () => {
			if (this.searchDebounce) activeWindow.clearTimeout(this.searchDebounce);
			this.smartSearchRequest++;
			this.searching = false;
			// Debounced so that typing does not rebuild the grid on every keystroke.
			this.searchDebounce = activeWindow.setTimeout(() => {
				this.query = search.value;
				// Editing the query drops back to instant local filtering; the
				// smart results no longer correspond to what is in the box.
				this.smartResults = null;
				this.smartQuery = '';
				this.applyFilter();
			}, 120);
		});
		search.addEventListener('keydown', (event: KeyboardEvent) => {
			// Escape clears the search before it closes the modal, so an
			// unwanted search does not cost the whole selection.
			if (event.key === 'Escape' && (this.smartResults !== null || search.value !== '')) {
				event.preventDefault();
				event.stopPropagation();
				this.smartSearchRequest++;
				this.searching = false;
				search.value = '';
				this.query = '';
				this.smartResults = null;
				this.smartQuery = '';
				this.applyFilter();
				return;
			}
			if (event.key !== 'Enter') return;
			event.preventDefault();
			// Enter searches; the modifier inserts, so a search cannot be
			// mistaken for a commit into the note.
			if (event.metaKey || event.ctrlKey) {
				// Both report their own failures; nothing here can act on a rejection.
				void this.insertSelection();
			} else {
				void this.runSmartSearch(search.value.trim());
			}
		});
		activeWindow.setTimeout(() => search.focus(), 0);

		const filters = toolbar.createDiv({cls: 'obsidian-immich-filters'});
		const options: Array<{key: TypeFilter, label: string}> = [
			{key: 'ALL', label: 'All'},
			{key: 'IMAGE', label: 'Photos'},
			{key: 'VIDEO', label: 'Videos'}
		];
		for (const option of options) {
			const button = filters.createEl('button', {cls: 'obsidian-immich-filter'});
			button.setText(option.label);
			button.toggleClass('is-active', this.typeFilter === option.key);
			button.onclick = () => {
				const abandon = this.smartResults !== null || this.searching;
				this.typeFilter = option.key;
				filters.findAll('.obsidian-immich-filter').forEach(el => el.removeClass('is-active'));
				button.addClass('is-active');
				if (abandon) this.abandonSmartSearch();
				this.applyFilter();
			};
		}

		const dates = toolbar.createDiv({cls: 'obsidian-immich-dates'});
		const dateInput = (label: string, onChange: (value: string) => void) => {
			const wrapper = dates.createEl('label', {cls: 'obsidian-immich-date'});
			wrapper.createSpan({text: label});
			const input = wrapper.createEl('input', {attr: {type: 'date'}});
			input.addEventListener('change', () => {
				onChange(input.value);
				if (this.smartResults !== null || this.searching) this.abandonSmartSearch();
				// The library is filtered by date on the server; an album is
				// already fully in memory, so it is filtered here.
				if (this.libraryMode) {
					this.restartLibrary();
				} else {
					this.applyFilter();
				}
			});
		};
		dateInput('From', value => { this.dateFrom = value; });
		dateInput('To', value => { this.dateTo = value; });
	}

	private buildGrid(parent: HTMLElement) {
		const scroller = parent.createDiv({cls: 'obsidian-immich-scroll'});
		this.gridEl = scroller.createDiv({cls: 'obsidian-immich-grid'});
		this.sentinelEl = scroller.createDiv({cls: 'obsidian-immich-sentinel'});

		this.observer = new IntersectionObserver(entries => {
			if (entries.some(entry => entry.isIntersecting)) {
				this.renderChunk();
			}
		}, {root: scroller, rootMargin: '400px'});
		this.observer.observe(this.sentinelEl);
	}

	// An IntersectionObserver only reports changes. Observing afresh makes it
	// report the sentinel's current state, so that if it is still in view after
	// a chunk or a page was added, the next one is pulled in too.
	private rearmObserver() {
		if (!this.observer || !this.sentinelEl) return;
		this.observer.unobserve(this.sentinelEl);
		this.observer.observe(this.sentinelEl);
	}

	private buildFooter(parent: HTMLElement) {
		const footer = parent.createDiv({cls: 'obsidian-immich-footer'});

		// Per-insert override of the configured default, so one photo can be
		// downloaded without a trip to settings.
		this.modeEl = footer.createDiv({cls: 'obsidian-immich-mode'});
		const linkHint = this.settings.linkFormat === 'codeblock'
			? 'Insert an immich code block - needs the server to stay online'
			: 'Insert a link to Immich - needs the server to stay online';
		const modes: Array<{key: InsertMode, label: string, hint: string}> = [
			{key: 'link', label: 'Link', hint: linkHint},
			{key: 'download', label: 'Download', hint: 'Save a copy into the vault'}
		];
		for (const mode of modes) {
			const button = this.modeEl.createEl('button', {cls: 'obsidian-immich-mode-option'});
			button.setText(mode.label);
			button.setAttribute('aria-label', mode.hint);
			button.toggleClass('is-active', this.insertMode === mode.key);
			button.setAttribute('aria-pressed', String(this.insertMode === mode.key));
			button.onclick = () => {
				if (this.importing) return;
				this.insertMode = mode.key;
				this.modeEl?.findAll('.obsidian-immich-mode-option').forEach(el => {
					el.removeClass('is-active');
					el.setAttribute('aria-pressed', 'false');
				});
				button.addClass('is-active');
				button.setAttribute('aria-pressed', 'true');
				this.updateStatus();
			};
		}

		this.cancelButtonEl = footer.createEl('button', {cls: 'obsidian-immich-cancel'});
		this.cancelButtonEl.setText('Cancel');
		this.cancelButtonEl.onclick = () => this.importer?.cancel();

		const clear = footer.createEl('button', {cls: 'obsidian-immich-clear'});
		clear.setText('Clear selection');
		clear.onclick = () => {
			if (this.importing) return;
			this.selection = [];
			this.gridEl?.findAll('.obsidian-immich-tile').forEach(el => el.removeClass('is-selected'));
			this.updateStatus();
		};

		this.insertButtonEl = footer.createEl('button', {cls: 'mod-cta obsidian-immich-insert'});
		this.insertButtonEl.onclick = () => this.insertSelection();
	}

	private setImporting(importing: boolean) {
		this.importing = importing;
		this.contentEl.toggleClass('is-importing', importing);
		if (this.insertButtonEl) this.insertButtonEl.disabled = importing;
	}

	private showProgress(progress: ImportProgress) {
		if (!this.statusEl) return;
		this.statusEl.setText(
			'Downloading ' + progress.index + ' of ' + progress.total +
			(progress.asset.fileName ? ' · ' + progress.asset.fileName : '')
		);
		if (this.insertButtonEl) this.insertButtonEl.setText('Downloading…');
	}

	// Immich's smart search matches on what a photo shows, which no amount of
	// local filename matching can approximate - so it runs against the server.
	private async runSmartSearch(query: string) {
		const request = ++this.smartSearchRequest;
		if (!query) {
			this.smartResults = null;
			this.smartQuery = '';
			this.searching = false;
			this.applyFilter();
			return;
		}

		this.searching = true;
		this.updateStatus();
		try {
			const results = (await smartSearch(this.creds, query, this.typeFilter, this.dateFrom, this.dateTo))
				.filter(asset => this.isInsertable(asset));
			if (request !== this.smartSearchRequest) return;
			this.remember(results);
			this.smartResults = results;
			this.smartQuery = query;
		} catch (error) {
			if (request !== this.smartSearchRequest) return;
			console.error('[Immich] Smart search failed:', error);
			new Notice('Smart search failed. ' + describeException(error));
			this.smartResults = null;
			this.smartQuery = '';
		} finally {
			if (request === this.smartSearchRequest) {
				this.searching = false;
				this.applyFilter();
			}
		}
	}

	private matches(asset: ImmichAsset, tokens: string[]): boolean {
		return (this.typeFilter === 'ALL' || asset.type === this.typeFilter)
			&& inDateRange(asset, this.dateFrom, this.dateTo)
			&& matchesQuery(asset, tokens);
	}

	private filterTokens(): string[] {
		// In smart mode the server has already decided which assets match, and
		// its ranking is the point - so only the type and date filters apply.
		return this.smartResults !== null ? [] : this.query.toLowerCase().split(/\s+/).filter(Boolean);
	}

	private applyFilter() {
		const source = this.smartResults ?? this.assets;
		const tokens = this.filterTokens();
		this.visible = source.filter(asset => this.matches(asset, tokens));
		this.libraryEmptyPages = 0;

		this.rendered = 0;
		if (this.gridEl) this.gridEl.empty();
		this.renderChunk();
		this.updateStatus();
	}

	// Library pages arrive while the grid is already showing earlier ones, so
	// they are appended rather than rebuilding everything already rendered.
	private appendVisible() {
		const tokens = this.filterTokens();
		const shown = new Set(this.visible.map(asset => asset.id));
		const before = this.visible.length;
		for (const asset of this.assets) {
			if (!shown.has(asset.id) && this.matches(asset, tokens)) {
				this.visible.push(asset);
			}
		}
		this.libraryEmptyPages = this.visible.length > before ? 0 : this.libraryEmptyPages + 1;
		// A filter can hide a whole page; keep going for a while until
		// something shows or the library runs out.
		this.renderChunk(!this.libraryStalled());
	}

	private libraryStalled(): boolean {
		return this.libraryEmptyPages >= 4;
	}

	private renderChunk(loadMore = true) {
		const grid = this.gridEl;
		if (!grid) return;

		if (this.rendered >= this.visible.length) {
			// Everything loaded so far is on screen; in library mode, fetch the
			// next page. Smart results are a single ranked page, so not then.
			if (loadMore && this.libraryMode && this.smartResults === null) {
				void this.loadLibraryPage();
			}
			return;
		}

		const end = Math.min(this.rendered + RENDER_CHUNK, this.visible.length);
		for (let i = this.rendered; i < end; i++) {
			this.renderTile(grid, this.visible[i]);
		}
		this.rendered = end;
		this.rearmObserver();
	}

	private renderTile(grid: HTMLElement, asset: ImmichAsset) {
		// A div rather than a button: Obsidian's own button styling imposes a
		// control height that collapses the tile regardless of aspect-ratio.
		const tile = grid.createDiv({cls: 'obsidian-immich-tile'});
		const selected = this.selection.includes(asset.id);
		tile.toggleClass('is-selected', selected);
		tile.setAttribute('role', 'button');
		tile.setAttribute('tabindex', '0');
		tile.setAttribute('aria-pressed', String(selected));
		tile.setAttribute('aria-label', asset.fileName || 'Immich asset');

		const img = tile.createEl('img', {attr: {loading: 'lazy', decoding: 'async', alt: ''}});
		// Reserve the correct shape up front so the rows do not jump as
		// thumbnails arrive. Immich's dimensions are a hint; the loaded image
		// is authoritative, which also sidesteps EXIF orientation differences.
		let ratio = asset.width > 0 && asset.height > 0 ? asset.width / asset.height : 1;
		tile.setCssProps({'--immich-ratio': String(ratio)});
		img.src = this.assetUrl(asset) + '/thumbnail?size=thumbnail&' + mediaAuthQuery(this.creds);
		img.onload = () => {
			if (img.naturalWidth === 0 || img.naturalHeight === 0) return;
			const loaded = img.naturalWidth / img.naturalHeight;
			// A thumbnail's ratio is off by a rounded pixel; correcting that
			// could rewrap the rows for no visible gain.
			if (Math.abs(loaded / ratio - 1) < 0.02) return;
			ratio = loaded;
			tile.setCssProps({'--immich-ratio': String(ratio)});
		};
		img.onerror = () => {
			tile.addClass('is-broken');
			tile.setText('Failed to load');
		};

		if (asset.type === 'VIDEO') {
			tile.createDiv({cls: 'obsidian-immich-badge'}).setText('Video');
		}
		tile.createDiv({cls: 'obsidian-immich-check'}).setText('✓');

		const caption = tile.createDiv({cls: 'obsidian-immich-caption'});
		caption.setText(asset.fileName || asset.taken.slice(0, 10));
		caption.setAttribute('title', [asset.fileName, asset.place, asset.taken.slice(0, 10)]
			.filter(Boolean).join(' · '));

		const setSelected = (on: boolean) => {
			const at = this.selection.indexOf(asset.id);
			if (on && at === -1) {
				this.selection.push(asset.id);
			} else if (!on && at !== -1) {
				this.selection.splice(at, 1);
			}
			tile.toggleClass('is-selected', on);
			tile.setAttribute('aria-pressed', String(on));
			this.updateStatus();
		};
		const toggle = () => {
			if (this.importing) return;
			setSelected(!this.selection.includes(asset.id));
		};

		tile.onclick = toggle;
		// Double-click inserts straight away, together with anything already
		// selected. The two clicks before it have toggled the tile twice.
		tile.ondblclick = () => {
			if (this.importing) return;
			setSelected(true);
			void this.insertSelection();
		};
		// The tile is not a real button, so it has to answer the keys one would.
		tile.addEventListener('keydown', (event: KeyboardEvent) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				toggle();
			}
		});
	}

	private assetUrl(asset: ImmichAsset): string {
		return this.creds.immichUrl + '/api/assets/' + asset.id;
	}

	// A link back to Immich, in the configured format - also the fallback
	// whenever a download fails.
	private linkTextFor(asset: ImmichAsset): string {
		return linkTextForEntries(this.creds, this.settings.linkFormat, [{id: asset.id, type: asset.type}]);
	}

	private isInsertable(asset: ImmichAsset): boolean {
		return asset.type === 'IMAGE' || asset.type === 'VIDEO';
	}

	private updateStatus() {
		const total = this.assets.length;
		const shown = this.visible.length;
		const picked = this.selection.length;
		const moreToLoad = this.libraryMode && this.libraryNextPage > 0;

		if (this.statusEl) {
			let scope: string;
			if (this.searching) {
				scope = 'Searching…';
			} else if (this.smartResults !== null) {
				// Say when the result set was capped rather than letting it look
				// like the album simply contains that many matches.
				const capped = this.smartResults.length >= SMART_SEARCH_LIMIT ? 'top ' : '';
				scope = capped + shown + ' result' + (shown === 1 ? '' : 's') +
					' for “' + this.smartQuery + '” · Esc to clear';
			} else if (this.libraryMode) {
				scope = (shown === total ? total + (total === 1 ? ' item' : ' items') : shown + ' of ' + total + ' items') +
					(this.libraryLoading ? ' · loading…' : moreToLoad ? ' loaded · scroll for more' : '');
			} else {
				scope = shown === total
					? total + (total === 1 ? ' item' : ' items')
					: shown + ' of ' + total + ' items';
			}
			this.statusEl.setText(picked > 0 ? scope + ' · ' + picked + ' selected' : scope);
		}

		if (this.insertButtonEl && !this.importing) {
			this.insertButtonEl.disabled = picked === 0;
			const verb = this.insertMode === 'download' ? 'Download' : 'Insert';
			this.insertButtonEl.setText(picked > 1 ? verb + ' ' + picked + ' items' : verb);
		}

		// Distinguish "no results" from "empty album" - the fix differs.
		const existing = this.gridEl?.parentElement?.querySelector('.obsidian-immich-noresults');
		const settled = !this.searching && !this.libraryLoading &&
			!(this.smartResults === null && moreToLoad && !this.libraryStalled());
		if (shown === 0 && settled && !existing && this.gridEl?.parentElement) {
			let message: string;
			if (this.smartResults !== null) {
				message = 'Immich found nothing ' + (this.libraryMode ? 'in your library' : 'in this album') +
					' matching “' + this.smartQuery + '”.';
			} else if (total === 0 && this.libraryMode) {
				message = this.dateFrom || this.dateTo
					? 'Nothing in your library was taken in that date range.'
					: 'Your Immich library has no photos or videos.';
			} else if (this.libraryMode) {
				message = 'Nothing among the ' + total + ' items loaded so far matches that filter. ' +
					'Press Enter to search the whole library by image content instead.';
			} else {
				message = 'Nothing matches that filter. Press Enter to search by image content instead.';
			}
			this.gridEl.parentElement.createDiv({cls: 'obsidian-immich-noresults'}).setText(message);
		} else if ((shown > 0 || !settled) && existing) {
			existing.remove();
		}
	}

	private async insertSelection() {
		if (this.selection.length === 0 || this.importing) return;

		const chosen = this.selection
			.map(id => this.known.get(id))
			.filter((asset): asset is ImmichAsset => asset !== undefined);
		if (chosen.length === 0) return;

		if (this.insertMode === 'link') {
			this.editor.replaceSelection(linkTextForEntries(
				this.creds, this.settings.linkFormat, chosen.map(asset => ({id: asset.id, type: asset.type}))
			));
			new Notice('Inserted ' + chosen.length + (chosen.length === 1 ? ' item' : ' items') + '.');
			this.close();
			return;
		}

		// Videos are far larger than photos and cannot be shrunk client-side, so
		// they are always an explicit choice. Asked before any network activity.
		let downloadVideos = false;
		const videos = chosen.filter(asset => asset.type === 'VIDEO').length;
		if (videos > 0) {
			const choice = await askAboutVideos(this.app, videos);
			if (choice === 'cancel') return;
			downloadVideos = choice === 'download';
		}

		// Captured now: downloads take time and the cursor may move meanwhile.
		// Writing the whole result once also keeps it to a single undo step.
		const from = this.editor.getCursor('from');
		const to = this.editor.getCursor('to');

		const importer = new AssetImporter(this.app, this.creds, this.sourcePath, {
			size: this.settings.downloadSize,
			reencode: this.settings.reencode,
			maxEdge: this.settings.maxEdge,
			quality: this.settings.jpegQuality,
			reuseExisting: this.settings.reuseExistingDownloads,
			renditionFallback: this.settings.renditionFallback,
			downloadVideos: downloadVideos
		});
		this.importer = importer;
		this.setImporting(true);

		try {
			const result = await importer.importAll(
				chosen,
				progress => this.showProgress(progress),
				asset => this.linkTextFor(asset)
			);

			if (result.cancelled) {
				new Notice(['Download cancelled. Nothing was inserted.'].concat(result.notes).join(' '), result.notes.length > 0 ? 12000 : 4000);
				return;
			}

			this.editor.replaceRange(result.markdown, from, to);
			const summary = ['Inserted ' + chosen.length + (chosen.length === 1 ? ' item' : ' items') + '.']
				.concat(result.notes).join(' ');
			new Notice(summary, result.notes.length > 0 ? 12000 : 4000);
			this.close();
		} catch (error) {
			console.error('[Immich] Import failed:', error);
			new Notice('Failed to insert. ' + describeException(error));
		} finally {
			if (this.importer === importer) {
				this.setImporting(false);
				this.importer = null;
				if (this.insertButtonEl) this.insertButtonEl.setText('Insert');
				this.updateStatus();
			}
		}
	}

	onClose() {
		this.importer?.cancel();
		if (this.searchDebounce) {
			activeWindow.clearTimeout(this.searchDebounce);
			this.searchDebounce = null;
		}
		this.smartSearchRequest++;
		this.libraryRequest++;
		this.searching = false;
		this.observer?.disconnect();
		this.observer = null;
		this.gridEl = null;
		this.sentinelEl = null;
		this.statusEl = null;
		this.insertButtonEl = null;
		this.searchEl = null;
		this.modeEl = null;
		this.cancelButtonEl = null;
		this.contentEl.empty();
	}
}

class SettingTab extends PluginSettingTab {
	plugin: ObsidianImmich;

	constructor(app: App, plugin: ObsidianImmich) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const {containerEl} = this;
		containerEl.empty();

		this.displayMigrationNotice(containerEl);

		const urlSetting = new Setting(containerEl)
			.setName('Immich URL')
			.setDesc('Full URL to your immich instance.');
		// Said here rather than on the next failed request, which would report it
		// as a connection problem and send the user looking at the wrong setting.
		const urlProblemEl = urlSetting.descEl.createDiv({cls: 'obsidian-immich-setting-error'});
		const showUrlProblem = (value: string) => {
			// Nothing to complain about while the field is simply still empty.
			const problem = value ? immichUrlProblem(value) : null;
			urlProblemEl.setText(problem ?? '');
			urlProblemEl.toggleClass('is-visible', problem !== null);
		};
		urlSetting.addText(text => text
			.setValue(this.plugin.settings.immichUrl)
			.onChange(async (value) => {
				this.plugin.settings.immichUrl = normalizeImmichUrl(value);
				showUrlProblem(this.plugin.settings.immichUrl);
				await this.plugin.saveSettings();
			}));
		showUrlProblem(this.plugin.settings.immichUrl);
		new Setting(containerEl)
			.setName('Immich API key')
			.setDesc('Stored in Obsidian\'s keychain. Obtained from {IMMICH_URL}/user-settings?isOpen=api-keys.')
			.addComponent(el => new SecretComponent(this.app, el)
				.setValue(this.plugin.settings.immichApiKeySecret)
				.onChange(async (secretId) => {
					this.plugin.settings.immichApiKeySecret = secretId ?? '';
					await this.plugin.saveSettings();
				}));
		new Setting(containerEl)
			.setName('Immich album ID (optional)')
			.setDesc('UUID of an album to restrict the picker to. Leave empty to browse your whole library.')
			.addText(text => text
				.setValue(this.plugin.settings.immichAlbum)
				.onChange(async (value) => {
					this.plugin.settings.immichAlbum = value.trim();
					await this.plugin.saveSettings();
				}));
		new Setting(containerEl)
			.setName('Immich album share key')
			.setDesc('Optional, stored in Obsidian\'s keychain. Share key which shows up in the URL of your ' +
				'album. Only used together with an album ID: links then carry this key rather than the API key.')
			.addComponent(el => new SecretComponent(this.app, el)
				.setValue(this.plugin.settings.immichAlbumKeySecret)
				.onChange(async (secretId) => {
					this.plugin.settings.immichAlbumKeySecret = secretId ?? '';
					await this.plugin.saveSettings();
				}));
		new Setting(containerEl).setName('Inserting').setHeading();

		new Setting(containerEl)
			.setName('Insert photos as')
			.setDesc('The picker has a Link/Download toggle that overrides this for a single insert.')
			.addDropdown(dropdown => dropdown
				.addOption('link', 'A link to Immich (needs the server online)')
				.addOption('download', 'A copy downloaded into the vault')
				.setValue(this.plugin.settings.insertMode)
				.onChange(async (value) => {
					this.plugin.settings.insertMode = value as InsertMode;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Link format')
			.setDesc('A code block stores only the asset IDs - the URL and key are resolved from these ' +
				'settings when the note is rendered, and several assets show as a slider. A full URL embeds ' +
				'the server address and a key directly in the note.')
			.addDropdown(dropdown => dropdown
				.addOption('codeblock', 'Code block (recommended)')
				.addOption('url', 'Full URL')
				.setValue(this.plugin.settings.linkFormat)
				.onChange(async (value) => {
					this.plugin.settings.linkFormat = value as LinkFormat;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl).setName('Downloads').setHeading();

		const sizeSetting = new Setting(containerEl)
			.setName('Downloaded size')
			.addDropdown(dropdown => dropdown
				.addOption('original', 'Original (largest, as uploaded)')
				.addOption('fullsize', 'Large')
				.addOption('preview', 'Medium (recommended)')
				.addOption('thumbnail', 'Small')
				.setValue(this.plugin.settings.downloadSize)
				.onChange(async (value) => {
					this.plugin.settings.downloadSize = value as RenditionSize;
					await this.plugin.saveSettings();
					// The warning and the fallback row below depend on this.
					this.display();
				}));
		sizeSetting.setDesc(this.plugin.settings.downloadSize === 'original'
			? 'Originals from phones are often HEIC, which Obsidian cannot display. With an album share ' +
				'key, Original and Large also require the share link to allow downloads.'
			: 'Medium and Small are rendered by Immich, so they are always a format Obsidian can display.');

		if (this.plugin.settings.downloadSize === 'original') {
			new Setting(containerEl)
				.setName('Fall back to a rendered image')
				.setDesc('When an original cannot be displayed by Obsidian (HEIC, RAW), download Immich\'s ' +
					'rendered version instead. With this off, such files are saved as-is and inserted as ' +
					'links rather than embedded images.')
				.addToggle(toggle => toggle
					.setValue(this.plugin.settings.renditionFallback)
					.onChange(async (value) => {
						this.plugin.settings.renditionFallback = value;
						await this.plugin.saveSettings();
					}));
		}

		new Setting(containerEl)
			.setName('Shrink images after downloading')
			.setDesc('Re-compresses images inside Obsidian. Strips EXIF metadata, including dates and ' +
				'location. Never applied to GIFs or SVGs.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.reencode)
				.onChange(async (value) => {
					this.plugin.settings.reencode = value;
					await this.plugin.saveSettings();
					this.display();
				}));

		if (this.plugin.settings.reencode) {
			new Setting(containerEl)
				.setName('Maximum edge')
				.setDesc('Longest side in pixels. Larger images are scaled down; smaller ones are left alone.')
				.addSlider(slider => slider
					.setLimits(256, 8192, 128)
					.setValue(this.plugin.settings.maxEdge)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.maxEdge = value;
						await this.plugin.saveSettings();
					}));

			new Setting(containerEl)
				.setName('JPEG quality')
				.setDesc('Lower means smaller files and more visible compression.')
				.addSlider(slider => slider
					.setLimits(30, 100, 5)
					.setValue(Math.round(this.plugin.settings.jpegQuality * 100))
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.jpegQuality = value / 100;
						await this.plugin.saveSettings();
					}));
		}

		new Setting(containerEl)
			.setName('Reuse existing downloads')
			.setDesc('If a photo has already been downloaded into this vault, link the existing file ' +
				'instead of downloading it again. Detected by the asset id in the filename, so renaming ' +
				'a downloaded file will cause it to be fetched again.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.reuseExistingDownloads)
				.onChange(async (value) => {
					this.plugin.settings.reuseExistingDownloads = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Test connection')
			.setDesc('Validate the connection between obsidian and your immich instance.')
			.addButton((button) => {
				button.setButtonText("Test connection")
				button.onClick(async() => {
					// Disabled while it runs: the test makes up to four requests,
					// and nothing else indicates that one is already in flight.
					button.setDisabled(true);
					try {
						await testConnection(this.plugin.credentials())
					} finally {
						button.setDisabled(false);
					}
				})
			})
	}

	// Shown only while pre-0.4.0 plaintext credentials are still in data.json.
	// Migration is opt-in, so nothing moves until the button is pressed.
	private displayMigrationNotice(containerEl: HTMLElement) {
		if (!hasLegacyPlaintextSecrets(this.plugin.settings)) {
			return;
		}

		const notice = containerEl.createDiv({cls: 'obsidian-immich-migration-notice'});
		notice.createEl('p', {
			text: 'Your Immich credentials are currently stored as plaintext in this vault\'s ' +
				'data.json. Move them into Obsidian\'s keychain, where they are encrypted by ' +
				'your operating system, and the plaintext copies will be removed.'
		});

		new Setting(notice)
			.setName('Move credentials to the keychain')
			.setDesc('Creates keychain entries for the credentials found in data.json.')
			.addButton((button) => {
				button.setCta();
				button.setButtonText('Move to keychain');
				button.onClick(async () => {
					button.setDisabled(true);
					try {
						const migrated = await this.plugin.migrateLegacySecrets();
						new Notice('Moved ' + migrated.length + ' credential(s) into the keychain: ' + migrated.join(', '));
						this.display();
					} catch (error) {
						console.error('[Immich] Failed to migrate credentials:', error);
						new Notice('Failed to move credentials into the keychain - check the console for additional information.');
						button.setDisabled(false);
					}
				});
			});
	}
}
