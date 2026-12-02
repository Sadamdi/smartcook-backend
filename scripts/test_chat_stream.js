// Behaviour test for the chat stream, with every dependency faked.
// Touches no database and no network. Run: node scripts/test_chat_stream.js
const assert = require('assert');
const path = require('path');

const src = (p) => path.join(__dirname, '..', 'src', p);
const fake = (p, exports) => {
	const file = require.resolve(src(p));
	require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

const query = (value) => {
	const q = Promise.resolve(value);
	q.sort = () => q;
	q.limit = () => q;
	q.select = () => q;
	q.populate = () => q;
	return q;
};

let saved = null;
const events = [];
const mark = (e) => events.push(e);

fake('models/ChatHistory.js', {
	findOne: () => Promise.resolve(null),
	findOneAndUpdate: (_f, update) => {
		saved = update;
		return Promise.resolve();
	},
});
fake('models/FridgeItem.js', { find: () => query([]) });
fake('models/Favorite.js', { find: () => query([]) });
fake('models/Recipe.js', {
	// The recipe search is slow on purpose: text must not wait for it.
	find: (filter) => {
		if (filter.created_by) return query([]);
		const slow = new Promise((resolve) =>
			setTimeout(() => {
				mark('search-done');
				resolve(
					filter.source === 'ai'
						? []
						: [{ _id: 'r1', title: 'Sop Ayam', image_url: 'http://x/a.jpg' }],
				);
			}, 150),
		);
		slow.sort = () => slow;
		slow.limit = () => slow;
		return slow;
	},
	findByIdAndUpdate: () => Promise.resolve(),
	create: () => Promise.resolve({}),
});
fake('services/imageSearchService.js', { searchBestImageUrl: async () => null });
fake('utils/logger.js', { logEvent: () => {}, buildRequestContext: () => ({}) });
fake('config/gemini.js', {
	getGeminiModel: () => ({
		startChat: () => ({
			sendMessageStream: async () => {
				mark('model-start');
				return {
					stream: (async function* () {
						yield { text: () => 'Halo ' };
						yield { text: () => 'dunia' };
					})(),
					response: Promise.resolve({ text: () => 'Halo dunia' }),
				};
			},
		}),
	}),
	getAllApiKeys: () => ['k'],
	loadApiKeyState: () => 0,
	saveApiKeyState: () => {},
	setKeyByIndex: () => {},
	is429Error: () => false,
	retryWithAllKeys: (fn) => fn(),
});

const { sendMessageStream } = require(src('controllers/chatController.js'));

const writes = [];
const res = {
	headersSent: false,
	writableEnded: false,
	setHeader() {},
	flushHeaders() {
		this.headersSent = true;
	},
	write(chunk) {
		const data = JSON.parse(String(chunk).replace(/^data: /, ''));
		if (data.text) mark('text');
		writes.push(data);
	},
	end() {
		this.writableEnded = true;
	},
	status() {
		return this;
	},
	json() {},
};

(async () => {
	await sendMessageStream(
		{ body: { message: 'cari resep sop ayam' }, user: { _id: 'u1', name: 'A' } },
		res,
		(e) => {
			throw e;
		},
	);

	assert.ok(
		events.indexOf('text') < events.indexOf('search-done'),
		`text should stream before the recipe search ends: ${events}`,
	);
	const embed = writes.find((w) => w.type === 'recipe_embed');
	assert.ok(embed, 'recipe cards are still sent');
	assert.strictEqual(embed.recipes[0].title, 'Sop Ayam');
	const done = writes.find((w) => w.done);
	assert.strictEqual(done.fullReply, 'Halo dunia');
	assert.ok(saved.$push.messages.$each.length === 2, 'both messages saved');
	assert.strictEqual(saved.$push.messages.$slice, -200);
	assert.strictEqual(
		saved.$push.messages.$each[1].recipe_embeds[0].title,
		'Sop Ayam',
	);
	assert.ok(res.writableEnded);
	console.log('chat stream: OK', events.join(' > '));
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
