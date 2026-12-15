// Email Template send: unit tests against the built package (run `npm run build` first).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { NodeApiError, NodeOperationError } = require('n8n-workflow');

const { WebzzConnect } = require('../dist/nodes/WebzzConnect/WebzzConnect.node.js');
const { EMAIL_VARIABLES_NOTICE } = require('../dist/nodes/WebzzConnect/descriptions/EmailTemplateDescription.js');

const BASE = 'https://app.webzz.io';
const ACCOUNT = `${BASE}/api/v1/accounts/7`;
const SECRET_KEY = 'wz_live_SENTINEL_KEY_123';
const SECRET_VALUE = 'SENTINEL_VALUE_456';

const INBOXES = [
	{ id: 3, name: 'Support mail', channel_type: 'Channel::Email' },
	{ id: 4, name: 'Sales WhatsApp', channel_type: 'Channel::Whatsapp' },
	{ id: 5, name: 'Web chat', channel_type: 'Channel::WebWidget' },
	{ id: 6, name: 'Billing mail', channel_type: 'Channel::Email' },
];
const EMAIL_TEMPLATES = [
	{ id: 1, inbox_id: 3, source: 'local', name: 'welcome_email', subject: 'Welcome {{first_name}}', variables: ['first_name', 'ad_name'] },
	{ id: 2, inbox_id: 3, source: 'brevo', name: 'synced_promo', subject: 'Promo {{code}}', variables: ['code'] },
	{ id: 3, inbox_id: 3, source: 'local', name: 'local_news', subject: 'News', variables: [] },
];

function refusal(status, body, headers = {}) {
	return { httpCode: String(status), message: `status ${status}`, response: { status, data: body, headers } };
}

// Like n8n, extractValue turns a resource locator value into its value.
function extract(value, options) {
	return options?.extractValue && value && typeof value === 'object' && value.__rl ? value.value : value;
}

/** An execute/load-options context. `handler(method, path, body)` answers each request. */
/**
 * An execute/load-options context. `wrapped`: refusals are thrown the way n8n-core's
 * httpRequestWithAuthentication throws them, already wrapped in a NodeApiError.
 */
function context({ parameters = {}, handler = () => ({ id: 8 }), typeVersion = 1.2, continueOnFail = false, authentication = 'apiKey', wrapped = false }) {
	const calls = [];
	const params = { resource: 'emailTemplate', operation: 'send', ...parameters };
	const ctx = {
		getNode: () => ({ name: 'WebzzConnect', type: 'webzzConnect', typeVersion, position: [0, 0], parameters: {} }),
		getInputData: () => [{ json: {} }],
		continueOnFail: () => continueOnFail,
		getNodeParameter: (name, _i, fallback, options) => {
			if (name === 'authentication') return authentication;
			if (name === 'variables.values') return params.variables?.values ?? fallback;
			return name in params ? extract(params[name], options) : fallback;
		},
		getCurrentNodeParameter: (name) => params[name],
		getCredentials: async () => ({ apiKey: SECRET_KEY, oauthTokenData: { account_id: 7 } }),
		helpers: {
			httpRequestWithAuthentication: async (credential, options) => {
				calls.push({ method: options.method, url: options.url, body: options.body, qs: options.qs });
				if (options.url.endsWith('/api/v1/token_info')) return { account: { id: 7 } };
				const path = options.url.replace(ACCOUNT, '');
				const answer = await handler(options.method, path, options.body);
				if (answer?.httpCode) throw wrapped ? new NodeApiError(ctx.getNode(), Object.assign(new Error(answer.message), answer)) : answer;
				return answer;
			},
			constructExecutionMetaData: (data) => data,
			returnJsonArray: (data) => (Array.isArray(data) ? data : [data]).map((json) => ({ json })),
		},
	};
	return { ctx, calls };
}

const apiCalls = (calls) => calls.filter((c) => !c.url.endsWith('/api/v1/token_info'));
const posts = (calls) => calls.filter((c) => c.method === 'POST');

const mapper = (value, schemaIds = Object.keys(value)) => ({
	mappingMode: 'defineBelow',
	value,
	schema: schemaIds.map((id) => ({ id, displayName: id, required: true, display: true, type: 'string' })),
});

const SEND = {
	inboxId: '3',
	contactId: { __rl: true, mode: 'id', value: '9' },
	template: 'welcome_email',
	templateFields: mapper({ first_name: 'Dana', ad_name: 'Spring sale' }),
};

async function run(parameters, options = {}) {
	const { ctx, calls } = context({ parameters: { ...SEND, ...parameters }, ...options });
	const out = await new WebzzConnect().execute.call(ctx);
	return { calls, out: out[0].map((entry) => entry.json) };
}

async function failure(parameters, options = {}) {
	const { ctx, calls } = context({ parameters: { ...SEND, ...parameters }, ...options });
	try {
		await new WebzzConnect().execute.call(ctx);
	} catch (error) {
		return { error, calls: apiCalls(calls) };
	}
	assert.fail('expected the item to fail');
}

// --- Description ---

const description = new WebzzConnect().description;
const emailProps = description.properties.filter((p) => p.displayOptions?.show?.resource?.includes('emailTemplate'));

test('description: Email Template resource with one Send operation; node version unchanged', () => {
	const resource = description.properties.find((p) => p.name === 'resource');
	assert.ok(resource.options.some((o) => o.name === 'Email Template' && o.value === 'emailTemplate'));
	assert.deepEqual(description.version, [1, 1.1, 1.2]);
	assert.equal(description.defaultVersion, 1.2);
	const operation = emailProps.find((p) => p.name === 'operation');
	assert.deepEqual(operation.options.map((o) => [o.value, o.action]), [['send', 'Send email template']]);
});

test('description: fields in order, notice directly above Template Variables', () => {
	const names = emailProps.map((p) => p.name).filter((name, index, all) => all.indexOf(name) === index);
	assert.deepEqual(names, ['operation', 'inboxId', 'contactId', 'initialStatus', 'template', 'variablesNotice', 'templateFields', 'variables']);
	const notice = emailProps.find((p) => p.name === 'variablesNotice');
	assert.equal(notice.type, 'notice');
	assert.equal(notice.displayName, EMAIL_VARIABLES_NOTICE);
	const inbox = emailProps.find((p) => p.name === 'inboxId');
	assert.equal(inbox.typeOptions.loadOptionsMethod, 'getEmailInboxes');
	const template = emailProps.find((p) => p.name === 'template');
	assert.equal(template.typeOptions.loadOptionsMethod, 'getEmailTemplates');
	assert.deepEqual(template.typeOptions.loadOptionsDependsOn, ['inboxId']);
	const fields = emailProps.find((p) => p.name === 'templateFields');
	assert.equal(fields.typeOptions.resourceMapper.resourceMapperMethod, 'getEmailTemplateFields');
	assert.deepEqual(fields.typeOptions.resourceMapper.fieldWords, { singular: 'variable', plural: 'variables' });
});

test('M8: the notice says values are rendered as templates and to prefer the contact fields (text B)', () => {
	assert.match(EMAIL_VARIABLES_NOTICE, /WebzzConnect renders each value as a template against the contact, inbox, account and sender/);
	assert.match(EMAIL_VARIABLES_NOTICE, /prefer the contact's own fields over raw form answers from the trigger/);
	assert.match(EMAIL_VARIABLES_NOTICE, /\{\{ \$json\.contact\.name \|\| 'there' \}\}/);
});

// --- Loaders ---

test('AC4: email sends list only email inboxes, WhatsApp sends only WhatsApp inboxes', async () => {
	const { ctx } = context({ handler: () => ({ payload: INBOXES }) });
	const methods = new WebzzConnect().methods.loadOptions;
	assert.deepEqual(await methods.getEmailInboxes.call(ctx), [
		{ name: 'Support mail', value: '3' },
		{ name: 'Billing mail', value: '6' },
	]);
	assert.deepEqual(await methods.getWhatsAppInboxes.call(ctx), [{ name: 'Sales WhatsApp', value: '4' }]);
});

test('templates: the inbox\'s local templates (the ones WebzzConnect sends), value = the name', async () => {
	const { ctx, calls } = context({ parameters: { inboxId: '3' }, handler: () => ({ payload: EMAIL_TEMPLATES }) });
	const options = await new WebzzConnect().methods.loadOptions.getEmailTemplates.call(ctx);
	assert.deepEqual(options.map((o) => [o.name, o.value]), [
		['welcome_email', 'welcome_email'],
		['local_news', 'local_news'],
	]);
	assert.deepEqual(apiCalls(calls).map((c) => `${c.method} ${c.url}`), [`GET ${ACCOUNT}/inboxes/3/email_templates`]);
	const empty = context({ parameters: { inboxId: '' } });
	assert.deepEqual(await new WebzzConnect().methods.loadOptions.getEmailTemplates.call(empty.ctx), []);
	assert.equal(apiCalls(empty.calls).length, 0);
});

test('AC2: the mapper has one required string field per variable, named as written', async () => {
	const load = async (template) => {
		const { ctx } = context({ parameters: { inboxId: '3', template }, handler: () => ({ payload: EMAIL_TEMPLATES }) });
		return (await new WebzzConnect().methods.resourceMapping.getEmailTemplateFields.call(ctx)).fields;
	};
	const fields = await load('welcome_email');
	assert.deepEqual(fields.map((f) => [f.id, f.displayName]), [['first_name', 'first_name'], ['ad_name', 'ad_name']]);
	assert.ok(fields.every((f) => f.type === 'string' && f.required && f.display));
	assert.deepEqual(await load('local_news'), []);
	assert.deepEqual(await load('synced_promo'), []);
	assert.deepEqual(await load('unknown'), []);
});

test('M18b: loaders refuse a path-steering inbox before any request', async () => {
	const { ctx, calls } = context({ parameters: { inboxId: '5/../contacts/1', template: 'welcome_email' } });
	const methods = new WebzzConnect().methods;
	await assert.rejects(methods.loadOptions.getEmailTemplates.call(ctx), NodeOperationError);
	await assert.rejects(methods.resourceMapping.getEmailTemplateFields.call(ctx), NodeOperationError);
	assert.equal(apiCalls(calls).length, 0);
});

// --- Send ---

test('AC1: mapper values become template_params; one POST, no content/category/language; output is the conversation', async () => {
	const { calls, out } = await run({}, { handler: () => ({ id: 8, inbox_id: 3, messages: [] }) });
	assert.deepEqual(apiCalls(calls).map((c) => `${c.method} ${c.url}`), [`POST ${ACCOUNT}/conversations`]);
	assert.deepEqual(posts(calls)[0].body, {
		inbox_id: '3',
		contact_id: '9',
		message: { template_params: { name: 'welcome_email', processed_params: { body: { first_name: 'Dana', ad_name: 'Spring sale' } } } },
	});
	assert.equal(out[0].id, 8);
});

test('AC2: name/value pairs replace the mapper when filled; blank names are skipped', async () => {
	const { calls } = await run({
		template: 'welcome_email',
		templateFields: { mappingMode: 'defineBelow', value: null },
		variables: { values: [{ name: 'first_name', value: 'Dana' }, { name: ' ad_name ', value: 'Spring' }, { name: '', value: 'x' }] },
	});
	assert.deepEqual(posts(calls)[0].body.message.template_params, {
		name: 'welcome_email',
		processed_params: { body: { first_name: 'Dana', ad_name: 'Spring' } },
	});
});

test('status is sent only when set', async () => {
	assert.equal('status' in posts((await run({ initialStatus: '' })).calls)[0].body, false);
	assert.equal(posts((await run({ initialStatus: 'resolved' })).calls)[0].body.status, 'resolved');
});

test('AC3: an empty, whitespace or unmapped variable fails the item with zero requests, naming the variable only', async () => {
	const cases = [
		[{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: '' }) }, 'ad_name'],
		[{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: '   ' }) }, 'ad_name'],
		[{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: null }) }, 'ad_name'],
		[{ templateFields: mapper({ first_name: SECRET_VALUE }, ['first_name', 'ad_name']) }, 'ad_name'],
		[{ variables: { values: [{ name: 'first_name', value: SECRET_VALUE }, { name: 'ad_name', value: '' }] } }, 'ad_name'],
	];
	for (const [parameters, name] of cases) {
		const { error, calls } = await failure(parameters);
		assert.ok(error instanceof NodeOperationError, name);
		assert.equal(error.message, `Variable '${name}' is empty. Every template variable needs a value. Nothing was sent for this item`);
		assert.equal(calls.length, 0);
		assert.ok(!JSON.stringify({ m: error.message, d: error.description }).includes(SECRET_VALUE));
	}
});

test('M18b: a path-steering inbox or contact fails the item with zero requests', async () => {
	for (const parameters of [{ inboxId: '5/../contacts/1' }, { contactId: { __rl: true, mode: 'id', value: '5/../contacts/1' } }, { contactId: '5/../contacts/1' }]) {
		const { error, calls } = await failure(parameters, { typeVersion: typeof parameters.contactId === 'string' ? 1 : 1.2 });
		assert.ok(error instanceof NodeOperationError);
		assert.equal(calls.length, 0);
	}
});

test('a blank template name is left to the server: its template_not_found passes through', async () => {
	const { error, calls } = await failure(
		{ template: '  ' },
		{ handler: () => refusal(422, { message: 'No email template named  in this inbox', error_code: 'template_not_found' }) },
	);
	assert.equal(posts(calls)[0].body.message.template_params.name, '');
	assert.match(error.message, /\(template_not_found\)$/);
});

for (const wrapped of [false, true]) test(`AC3/AC7/AC8/AC9 + M18a/M21${wrapped ? ' (n8n-wrapped errors)' : ''}: refusals surface the server message and code; one POST only; no secrets`, async () => {
	const cases = [
		[422, { message: 'The template welcome_email was not found in this inbox', error_code: 'template_not_found' }, /^\[422\] The template welcome_email was not found in this inbox \(template_not_found\)$/],
		[422, { message: 'Missing values for: ad_name', error_code: 'missing_variables' }, /^\[422\] Missing values for: ad_name \(missing_variables\)$/],
		[422, { message: 'Invalid value for: first_name', error_code: 'invalid_variables' }, /^\[422\] Invalid value for: first_name \(invalid_variables\)$/],
		[422, { message: 'This contact has no email address', error_code: 'contact_no_email' }, /^\[422\] This contact has no email address \(contact_no_email\)$/],
		[403, { error: 'insufficient_scope', message: 'The access token does not allow this request' }, /^\[403\] This connection can't send this email: its access lacks conversations:reply and contacts:view\..*\(insufficient_scope\)$/],
		[403, { error: 'forbidden', message: 'You are not allowed to do this' }, /^\[403\] This connection can't send in this inbox\. For a person or a virtual agent, its role needs Reply on Conversations and View on Contacts, plus access to this inbox\. For an inbox-limited API key, add this inbox to the key\. Nothing was sent\. \(forbidden\)$/],
		[403, { error: 'forbidden', message: 'Your role does not allow this request' }, /\(forbidden\)$/],
		[403, { message: 'You are not allowed to do this' }, /\(forbidden\)$/],
		[403, { error: 'feature_disabled', message: 'Your plan does not include this' }, /^\[403\] Your plan does not include this \(feature_disabled\)$/],
		[404, { error: 'Resource could not be found' }, /^Not found: check the inbox, contact and template IDs belong to this account\. Nothing was sent$/],
	];
	for (const [status, body, expected] of cases) {
		const { error, calls } = await failure(
			{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: 'x' }) },
			{ wrapped, handler: (method) => (method === 'POST' ? refusal(status, body) : { id: 1 }) },
		);
		assert.ok(error instanceof NodeApiError, `${status}`);
		assert.match(error.message, expected);
		assert.equal(String(error.httpCode), String(status));
		assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${ACCOUNT}/conversations`]);
		const shown = JSON.stringify({ m: error.message, d: error.description });
		assert.ok(!shown.includes(SECRET_KEY), `${status} leaks the key`);
		assert.ok(!shown.includes(SECRET_VALUE), `${status} leaks a value`);
	}
});

test('M18c: a WhatsApp inbox id by expression still issues the POST; the server refusal passes through', async () => {
	const { error, calls } = await failure(
		{ inboxId: '4' },
		{ handler: () => refusal(422, { message: 'This template is not an email template of the inbox', error_code: 'template_not_found' }) },
	);
	assert.equal(posts(calls)[0].body.inbox_id, '4');
	assert.match(error.message, /\(template_not_found\)$/);
});

test('continueOnFail: a refusal becomes an error item without the key or values', async () => {
	const { out } = await run(
		{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: '' }) },
		{ continueOnFail: true },
	);
	assert.match(out[0].error, /Variable 'ad_name' is empty/);
	const refused = await run(
		{ templateFields: mapper({ first_name: SECRET_VALUE, ad_name: 'x' }) },
		{ continueOnFail: true, handler: () => refusal(422, { message: 'This contact has no email address', error_code: 'contact_no_email' }) },
	);
	assert.match(refused.out[0].error, /contact_no_email/);
	for (const item of [...out, ...refused.out]) {
		assert.ok(!JSON.stringify(item).includes(SECRET_KEY));
		assert.ok(!JSON.stringify(item).includes(SECRET_VALUE));
	}
});

test('a 2xx send is returned as is: the email branch has no failed-message check', async () => {
	const { out } = await run({}, { handler: () => ({ id: 8, messages: [{ id: 1, status: 'failed' }] }) });
	assert.equal(out[0].id, 8);
});

// --- AC6: existing sends unchanged ---

test('AC6: WhatsApp template send and plain conversation create build the same requests on 1 and 1.2', async () => {
	const inbox = { id: 4, channel_type: 'Channel::Whatsapp', message_templates: [{ name: 'hello', language: 'en', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}' }] }] };
	for (const typeVersion of [1, 1.2]) {
		const contactId = typeVersion === 1 ? '9' : { __rl: true, mode: 'id', value: '9' };
		const wa = context({
			parameters: { resource: 'whatsAppTemplate', operation: 'send', inboxId: '4', contactId, template: 'hello::en', templateFields: mapper({ body_1: 'Dana' }) },
			handler: (method, path) => (path === '/inboxes' ? { payload: [inbox] } : { id: 8 }),
			typeVersion,
		});
		await new WebzzConnect().execute.call(wa.ctx);
		assert.deepEqual(posts(wa.calls)[0].body, {
			inbox_id: '4',
			contact_id: '9',
			message: { content: 'Hi Dana', template_params: { name: 'hello', category: 'UTILITY', language: 'en', processed_params: { body: { 1: 'Dana' } } } },
		});

		const plain = context({
			parameters: { resource: 'conversation', operation: 'create', inboxId: '3', contactId, content: 'hello' },
			typeVersion,
		});
		await new WebzzConnect().execute.call(plain.ctx);
		const body = posts(plain.calls)[0].body;
		assert.equal(body.inbox_id, '3');
		assert.equal(body.contact_id, '9');
		assert.equal(body.message.content, 'hello');
		assert.equal('template_params' in body.message, false);
	}
});

test('AC7: a 403 keeps the server\'s words in the description', async () => {
	const { error } = await failure({}, { handler: () => refusal(403, { error: 'insufficient_scope', message: 'The access token does not allow this request' }) });
	assert.equal(error.description, 'WebzzConnect answered: The access token does not allow this request');
});

// --- AC5: the example workflow (deal_created -> WhatsApp template -> email template) ---

test('AC5: the example workflow\'s sends use real parameters and build the expected requests', async () => {
	const workflow = require('../examples/lead-whatsapp-and-email.json');
	const trigger = workflow.nodes.find((n) => n.type.endsWith('.webzzConnectTrigger'));
	assert.deepEqual(trigger.parameters.events, ['deal_created']);
	assert.ok(trigger.webhookId);
	const sends = workflow.nodes.filter((n) => n.type === '@webzzconnect/n8n-nodes-webzzconnect.webzzConnect');
	assert.deepEqual(sends.map((n) => n.parameters.resource), ['whatsAppTemplate', 'emailTemplate']);
	assert.deepEqual(workflow.connections[trigger.name].main[0].map((c) => c.node), [sends[0].name]);
	assert.deepEqual(workflow.connections[sends[0].name].main[0].map((c) => c.node), [sends[1].name]);

	// Every parameter the example sets exists for its resource at its node version.
	const known = (resource, typeVersion) =>
		new Set(
			description.properties
				.filter((p) => {
					const show = p.displayOptions?.show ?? {};
					if (show.resource && !show.resource.includes(resource)) return false;
					const version = show['@version'];
					if (!version) return true;
					return version.some((v) => (typeof v === 'object' ? typeVersion >= v._cnd.gte : v === typeVersion));
				})
				.map((p) => p.name),
		);
	for (const send of sends) {
		const names = known(send.parameters.resource, send.typeVersion);
		for (const key of Object.keys(send.parameters)) assert.ok(names.has(key), `${send.name}: ${key}`);
		assert.equal(description.version.includes(send.typeVersion), true);
	}

	// n8n evaluates the expressions; here the deal_created contact (id 9, name Dana) stands in.
	const evaluate = (value) => {
		if (typeof value === 'string' && value.startsWith('=')) {
			if (value.includes('.contact.id')) return '9';
			if (value.includes('.contact.name')) return 'Dana';
			assert.fail(`unexpected expression ${value}`);
		}
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === 'schema' ? v : evaluate(v)]));
		}
		return value;
	};
	const bodies = [];
	for (const send of sends) {
		const parameters = { ...evaluate(send.parameters), inboxId: send.parameters.resource === 'emailTemplate' ? '3' : '4' };
		const inbox = { id: 4, channel_type: 'Channel::Whatsapp', message_templates: [{ name: 'welcome_lead', language: 'en', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}, thanks for your interest!' }] }] };
		const { ctx, calls } = context({
			parameters,
			typeVersion: send.typeVersion,
			handler: (method, path) => (path === '/inboxes' ? { payload: [inbox] } : { id: 8 }),
		});
		await new WebzzConnect().execute.call(ctx);
		bodies.push(posts(calls)[0].body);
	}
	assert.deepEqual(bodies, [
		{
			inbox_id: '4',
			contact_id: '9',
			message: {
				content: 'Hi Dana, thanks for your interest!',
				template_params: { name: 'welcome_lead', category: 'MARKETING', language: 'en', processed_params: { body: { 1: 'Dana' } } },
			},
		},
		{
			inbox_id: '3',
			contact_id: '9',
			message: { template_params: { name: 'welcome_email', processed_params: { body: { first_name: 'Dana' } } } },
		},
	]);
});

for (const wrapped of [false, true]) test(`AC7${wrapped ? ' (n8n-wrapped errors)' : ''}: insufficient_scope names exactly the scopes the WWW-Authenticate challenge lists`, async () => {
	const body = { error: 'insufficient_scope', message: 'The access token does not allow this request' };
	const lacks = async (header) => {
		const { error, calls } = await failure({}, { wrapped, handler: () => refusal(403, body, { 'www-authenticate': header }) });
		assert.equal(posts(calls).length, 1);
		return /its access lacks (.*?)\. Add/.exec(error.message)[1];
	};
	assert.equal(await lacks('Bearer error="insufficient_scope", scope="contacts:view"'), 'contacts:view');
	assert.equal(await lacks('Bearer error="insufficient_scope", scope="conversations:reply contacts:view", resource_metadata="https://x/.well-known/oauth-protected-resource"'), 'conversations:reply, contacts:view');
	assert.equal(await lacks('Bearer error="insufficient_scope"'), 'conversations:reply and contacts:view');
});

for (const wrapped of [false, true]) test(`R6${wrapped ? ' (n8n-wrapped errors)' : ''}: a proxy's HTML error page is not the headline; n8n's text for the status stays`, async () => {
	const page = '<html><body><h1>502 Bad Gateway</h1></body></html>';
	const { error } = await failure({}, { wrapped, handler: () => refusal(502, page) });
	assert.ok(!error.message.includes('<html'), error.message);
	assert.match(error.message, /bad gateway/i);
});

for (const wrapped of [false, true]) test(`R7${wrapped ? ' (n8n-wrapped errors)' : ''}: a firewall's HTML 403 page is neither in the message nor in the description`, async () => {
	const page = '<!DOCTYPE html><html><body>Access denied by firewall</body></html>';
	const { error } = await failure({}, { wrapped, handler: () => refusal(403, page) });
	assert.ok(!`${error.message} ${error.description}`.includes('<html'), `${error.message} | ${error.description}`);
	assert.match(error.message, /^\[403\] This connection can't send in this inbox\./);
});
