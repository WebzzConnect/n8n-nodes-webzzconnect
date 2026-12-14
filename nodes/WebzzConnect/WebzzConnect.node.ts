import type {
	IDataObject,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodeListSearchItems,
	INodeListSearchResult,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
	JsonObject,
	ResourceMapperFields,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { contactFields, contactOperations } from './descriptions/ContactDescription';
import { conversationFields, conversationOperations } from './descriptions/ConversationDescription';
import { dealFields, dealOperations } from './descriptions/DealDescription';
import {
	emailTemplateFields,
	emailTemplateOperations,
} from './descriptions/EmailTemplateDescription';
import {
	whatsAppTemplateFields,
	whatsAppTemplateOperations,
} from './descriptions/WhatsAppTemplateDescription';
import { connectionOperations } from './descriptions/ConnectionDescription';
import {
	COPY,
	asArray,
	asObject,
	BASE_URL,
	assertNotFailed,
	authenticationProperty,
	digitsOnly,
	errorForItem,
	getAccountId,
	getConnectionInfo,
	handleApiError,
	pairsToObject,
	parseAssignee,
	pathId,
	phonesMatch,
	readErrorInfo,
	simplifyContact,
	simplifyConversation,
	simplifyDeal,
	stripInternalKeys,
	unwrapContact,
	wzApiRequest,
	wzPaginate,
	wzRawRequest,
} from './GenericFunctions';

type Ctx = IExecuteFunctions | ILoadOptionsFunctions;

/** Display names of the ID parameters, for refusals that name the field. */
const ID_LABELS: Record<string, string> = {
	contactId: 'Contact ID',
	conversationId: 'Conversation ID',
	dealId: 'Deal ID',
	lineId: 'Product Line ID',
	noteId: 'Note ID',
};

/**
 * A record ID parameter as a path segment. Version 1.2 saves a resource locator, older versions
 * a plain string; extractValue reads both.
 */
function idParam(this: IExecuteFunctions, name: string, i: number): string {
	const value = this.getNodeParameter(name, i, '', { extractValue: true });
	return pathId.call(this, value, ID_LABELS[name]);
}

const PAGE_SIZE = 25;
const CONTACTS_PAGE_SIZE = 100;
/** Conversation search by text looks at the conversations of this many matching contacts. */
const CONTACTS_SEARCHED_FOR_CONVERSATIONS = 5;

function compact(values: IDataObject): IDataObject {
	const out: IDataObject = {};
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined || value === null || value === '') continue;
		out[key] = value;
	}
	return out;
}

/** Builds the contact request body from the node's field collections. */
function contactBody(fields: IDataObject): IDataObject {
	const body = compact({
		name: fields.name,
		email: fields.email,
		phone_number: fields.phoneNumber,
		identifier: fields.identifier,
	});
	const additional = compact({
		city: fields.city,
		company_name: fields.companyName,
		country: fields.country,
	});
	if (Object.keys(additional).length > 0) body.additional_attributes = additional;
	const custom = pairsToObject(fields.customAttributes as IDataObject | undefined);
	if (Object.keys(custom).length > 0) body.custom_attributes = custom;
	return body;
}

function dealBody(fields: IDataObject): IDataObject {
	const body = compact({
		title: fields.title,
		value: fields.value === 0 ? 0 : fields.value,
		currency: fields.currency,
		owner_id: fields.ownerId,
		expected_close_at: fields.expectedCloseAt,
	});
	const custom = pairsToObject(fields.customAttributes as IDataObject | undefined);
	if (Object.keys(custom).length > 0) body.custom_attributes = custom;
	return body;
}

/** Finds an existing contact by exact email or by phone (national or international form). */
async function findContact(
	this: IExecuteFunctions,
	email: string,
	phone: string,
): Promise<IDataObject | undefined> {
	const search = async (q: string): Promise<IDataObject[]> => {
		const response = await wzApiRequest.call(this, 'GET', '/contacts/search', { qs: { q } });
		return asArray(response);
	};

	if (email) {
		const match = (await search(email)).find(
			(contact) => String(contact.email ?? '').toLowerCase() === email.toLowerCase(),
		);
		if (match) return match;
	}
	if (phone) {
		const national = digitsOnly(phone).replace(/^0+/, '');
		const queries = [...new Set([phone, national].filter((q) => q.length > 0))];
		for (const q of queries) {
			const match = (await search(q)).find((contact) =>
				phonesMatch(String(contact.phone_number ?? ''), phone),
			);
			if (match) return match;
		}
	}
	return undefined;
}

async function createOrUpdateContact(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const email = (this.getNodeParameter('email', i, '') as string).trim();
	const phone = (this.getNodeParameter('phoneNumber', i, '') as string).trim();
	if (!email && !phone) {
		throw new NodeOperationError(
			this.getNode(),
			'Provide an email or a phone number to find the contact',
			{ itemIndex: i },
		);
	}
	const fields = {
		name: this.getNodeParameter('name', i, '') as string,
		email,
		phoneNumber: phone,
		...(this.getNodeParameter('additionalFields', i, {}) as IDataObject),
	};
	const body = contactBody(fields);

	const update = async (match: IDataObject) => {
		const patch = { ...body };
		// The stored number is already the same one: re-sending it in a national format risks a
		// needless uniqueness error.
		if (phone && phonesMatch(String(match.phone_number ?? ''), phone)) delete patch.phone_number;
		return unwrapContact(
			await wzApiRequest.call(this, 'PATCH', `/contacts/${pathId.call(this, match.id)}`, {
				body: patch,
			}),
		);
	};

	const existing = await findContact.call(this, email, phone);
	if (existing) return await update(existing);

	try {
		const created = await wzRawRequest.call(this, 'POST', '/contacts', { body });
		return unwrapContact(created);
	} catch (error) {
		// Phone and email are unique per account. WebzzConnect normalizes a national phone number
		// to international form, so a miss above can still collide: look again and update instead.
		if (readErrorInfo(error).status === 422) {
			const retry = await findContact.call(this, email, phone);
			if (retry) return await update(retry);
			// A virtual agent sees only the contacts of its own conversations: the match exists but is hidden.
			if ((await getConnectionInfo.call(this)).kind === 'agent') {
				throw new NodeOperationError(this.getNode(), COPY.contactNotVisible);
			}
		}
		return handleApiError.call(this, error);
	}
}

interface WhatsAppTemplate {
	name?: string;
	language?: string;
	category?: string;
	status?: string;
	components?: Array<{
		type?: string;
		text?: string;
		format?: string;
		buttons?: Array<{ type?: string; url?: string }>;
	}>;
}

async function fetchInboxes(this: Ctx): Promise<IDataObject[]> {
	return asArray(await wzApiRequest.call(this, 'GET', '/inboxes'));
}

/** The conversation after a write. A 404 means this connection no longer sees it (a virtual agent that let go): undefined. */
async function readBack(this: IExecuteFunctions, id: string): Promise<IDataObject | undefined> {
	try {
		return asObject(await wzRawRequest.call(this, 'GET', `/conversations/${id}`));
	} catch (error) {
		if (readErrorInfo(error).status === 404) return undefined;
		return handleApiError.call(this, error);
	}
}

/**
 * Team first, then agent: a team change clears or auto-picks the agent. A virtual agent hands off to
 * one target, so both set on an agent connection is refused before any write (the server still
 * refuses the second write with 409 if this check is bypassed).
 */
async function assignConversation(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const id = idParam.call(this, 'conversationId', i);
	const assignee = parseAssignee.call(this, this.getNodeParameter('agentId', i, ''));
	const teamId = String(this.getNodeParameter('teamId', i, '') ?? '').trim();
	const note = String(this.getNodeParameter('handoffNote', i, '') ?? '');
	if (!assignee && !teamId) {
		throw new NodeOperationError(this.getNode(), COPY.assignNoTarget, { itemIndex: i });
	}
	if (assignee && teamId) {
		const { kind } = await getConnectionInfo.call(this);
		if (!kind) {
			throw new NodeOperationError(
				this.getNode(),
				COPY.connectionKindUnknown,
				{ itemIndex: i },
			);
		}
		if (kind === 'agent') {
			throw new NodeOperationError(this.getNode(), COPY.handoffOneTarget, { itemIndex: i });
		}
	}
	let team: IDataObject | undefined;
	if (teamId) {
		// The note rides on the team call too: the server refuses a note on a team change, so the server decides
		// (team-only, or team + agent from a non-agent connection) and nothing is written before the refusal.
		const body: IDataObject = { team_id: Number(pathId.call(this, teamId, 'Team Name or ID')) };
		if (note) body.handoff_note = note;
		team = asObject(await wzApiRequest.call(this, 'POST', `/conversations/${id}/assignments`, { body }));
		if (team.id === undefined) {
			throw new NodeOperationError(
				this.getNode(),
				`Team ${teamId} was not assigned. Check that the team exists.`,
				{ itemIndex: i },
			);
		}
	}
	let assigned: IDataObject = {};
	if (assignee) {
		const body: IDataObject = { assignee_id: assignee.id, assignee_type: assignee.type };
		if (note) body.handoff_note = note;
		assigned = asObject(
			await wzApiRequest.call(this, 'POST', `/conversations/${id}/assignments`, { body }),
		);
	}
	const conversation = await readBack.call(this, id);
	if (conversation) return conversation;
	return {
		id: Number(id),
		...(assignee && {
			assignee: {
				id: Number(assignee.id),
				name: assigned.available_name ?? assigned.name ?? null,
				type: assignee.type,
			},
		}),
		...(team && { team: { id: team.id, name: team.name ?? null } }),
	};
}

/**
 * An explicit null clears the field server-side, so these bodies bypass compact(). The note rides
 * on the agent call (what makes a virtual agent's unassign a hand-off), or on the team call when only
 * the team is removed.
 */
async function unassignConversation(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const id = idParam.call(this, 'conversationId', i);
	const from = this.getNodeParameter('unassignFrom', i, 'agent') as string;
	const note = String(this.getNodeParameter('handoffNote', i, '') ?? '');
	// Separate calls: assignee_id takes precedence over team_id when both are present.
	if (from === 'team' || from === 'both') {
		// Team only: the note goes on the team call, so the server refuses it instead of it being dropped.
		const body: IDataObject = { team_id: null };
		if (note && from === 'team') body.handoff_note = note;
		await wzApiRequest.call(this, 'POST', `/conversations/${id}/assignments`, { body });
	}
	if (from === 'agent' || from === 'both') {
		const body: IDataObject = { assignee_id: null };
		if (note) body.handoff_note = note;
		await wzApiRequest.call(this, 'POST', `/conversations/${id}/assignments`, { body });
	}
	return (await readBack.call(this, id)) ?? { id: Number(id), assignee: null };
}

/**
 * `status` is always sent: toggle_status flips the conversation when it is missing.
 * `snoozed_until` is Unix seconds and the key is omitted when empty (an empty value raises).
 */
async function updateConversationStatus(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const id = idParam.call(this, 'conversationId', i);
	const status = this.getNodeParameter('status', i) as string;
	const body: IDataObject = { status };
	const snoozeUntil = status === 'snoozed' ? this.getNodeParameter('snoozeUntil', i, '') : '';
	if (snoozeUntil !== '' && snoozeUntil !== undefined && snoozeUntil !== null) {
		const millis = new Date(String(snoozeUntil)).getTime();
		if (Number.isNaN(millis)) {
			throw new NodeOperationError(
				this.getNode(),
				`'Snooze Until' must be a date and time, e.g. 2026-12-01T09:00:00, but got "${String(snoozeUntil)}"`,
				{ itemIndex: i },
			);
		}
		body.snoozed_until = Math.floor(millis / 1000);
	}
	const written = asObject(
		await wzApiRequest.call(this, 'POST', `/conversations/${id}/toggle_status`, { body }),
	);
	return (
		(await readBack.call(this, id)) ?? {
			id: Number(id),
			status: asObject(written.payload).current_status ?? status,
		}
	);
}

const HTTP_URL = /^https?:\/\//i;

/** Lets the server fetch the URL (API key / OAuth): answers the signed blob id for `attachments`. */
async function uploadByUrl(this: IExecuteFunctions, url: string, i: number): Promise<string> {
	const upload = asObject(
		await wzApiRequest.call(this, 'POST', '/upload', { body: { external_url: url } }),
	);
	if (!upload.blob_id) {
		throw new NodeOperationError(
			this.getNode(),
			"WebzzConnect did not return the uploaded file. Check that the 'File URL' (or 'Header Media URL') is a public link, then run again.",
			{ itemIndex: i },
		);
	}
	return String(upload.blob_id);
}

/** Rows of a Buttons / Rows fixedCollection as message items. An empty ID falls back to the title. */
function interactiveItems(
	collection: IDataObject | undefined,
	withListFields: boolean,
): IDataObject[] {
	const entries = (collection?.values as IDataObject[] | undefined) ?? [];
	return entries.map((entry) => {
		const title = String(entry.title ?? '');
		const value = String(entry.value ?? '');
		const item: IDataObject = { title, value: value || title };
		if (withListFields) {
			if (entry.description) item.description = String(entry.description);
			if (entry.section) item.section = String(entry.section);
		}
		return item;
	});
}

/**
 * `content_attributes` of an interactive (input_select) message, and the media header URL if any.
 * Meta's limits are checked by WebzzConnect, not here; only what needs no server is refused early.
 */
function interactiveAttributes(
	this: IExecuteFunctions,
	i: number,
	type: string,
): { attributes: IDataObject; mediaUrl?: string } {
	let items: IDataObject[];
	if (type === 'button') {
		items = interactiveItems(this.getNodeParameter('buttons', i, {}) as IDataObject, false);
	} else if (type === 'list') {
		items = interactiveItems(this.getNodeParameter('rows', i, {}) as IDataObject, true);
	} else {
		items = [
			{
				title: String(this.getNodeParameter('ctaText', i, '') ?? ''),
				value: String(this.getNodeParameter('ctaUrl', i, '') ?? '').trim(),
			},
		];
	}
	const interactive: IDataObject = { type };
	const options = this.getNodeParameter('interactiveOptions', i, {}) as IDataObject;
	const headerType = String(options.headerType ?? 'none');
	let mediaUrl: string | undefined;
	if (
		(headerType === 'none' || headerType === 'text') &&
		String(options.headerMediaUrl ?? '').trim()
	) {
		throw new NodeOperationError(
			this.getNode(),
			"Choose 'Header Type' Image, Video or Document to use 'Header Media URL'",
			{ itemIndex: i },
		);
	}
	if (headerType === 'text') {
		interactive.header = { type: 'text', text: String(options.headerText ?? '') };
	} else if (headerType !== 'none') {
		if (type === 'list') {
			throw new NodeOperationError(
				this.getNode(),
				"A list can only have a text header. Choose 'Header Type' Text or None.",
				{ itemIndex: i },
			);
		}
		mediaUrl = String(options.headerMediaUrl ?? '').trim();
		if (!HTTP_URL.test(mediaUrl)) {
			throw new NodeOperationError(
				this.getNode(),
				`Enter a 'Header Media URL' starting with http:// or https:// for the ${headerType} header`,
				{ itemIndex: i },
			);
		}
		interactive.header = { type: headerType };
	}
	const footer = String(options.footer ?? '');
	if (footer) interactive.footer = { text: footer };
	if (type === 'list') {
		const menu = String(this.getNodeParameter('listButton', i, '') ?? '');
		if (menu) interactive.button = menu;
	}
	return { attributes: { items, interactive }, mediaUrl };
}

/**
 * Text: a file is uploaded first (the server fetches the URL and answers a signed blob id), then
 * the message references it in `attachments`; the text becomes optional when a file is given.
 * Buttons, list and link button: an `input_select` message, a media header is its one attachment.
 */
/** The message a conversation create answered with, if any. */
function firstMessage(conversation: IDataObject): unknown {
	return Array.isArray(conversation.messages) ? conversation.messages[0] : undefined;
}

async function sendConversationMessage(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const id = idParam.call(this, 'conversationId', i);
	const type = this.getNodeParameter('messageType', i, 'text') as string;
	const content = String(this.getNodeParameter('content', i, '') ?? '');
	const body: IDataObject = { message_type: 'outgoing' };
	let fileUrl = '';
	if (type === 'text') {
		const options = this.getNodeParameter('options', i, {}) as IDataObject;
		fileUrl = String(this.getNodeParameter('fileUrl', i, '') ?? '').trim();
		if (!content && !fileUrl) {
			throw new NodeOperationError(this.getNode(), "Enter a 'Message', a 'File URL', or both", {
				itemIndex: i,
			});
		}
		if (fileUrl && !HTTP_URL.test(fileUrl)) {
			throw new NodeOperationError(this.getNode(), "'File URL' must start with http:// or https://", {
				itemIndex: i,
			});
		}
		body.private = options.private === true;
	} else {
		if (!content) {
			throw new NodeOperationError(
				this.getNode(),
				"Enter the 'Message': it is the body of the buttons, list or link button",
				{ itemIndex: i },
			);
		}
		const { attributes, mediaUrl } = interactiveAttributes.call(this, i, type);
		body.content_type = 'input_select';
		body.content_attributes = attributes;
		fileUrl = mediaUrl ?? '';
	}
	if (content) body.content = content;
	if (fileUrl) body.attachments = [await uploadByUrl.call(this, fileUrl, i)];
	const message = asObject(
		await wzApiRequest.call(this, 'POST', `/conversations/${id}/messages`, { body }),
	);
	assertNotFailed.call(this, message, i);
	return message;
}

/** Merged into the existing attributes: the endpoint replaces the whole hash. */
async function setCustomAttributes(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const id = idParam.call(this, 'conversationId', i);
	const updates = pairsToObject(this.getNodeParameter('customAttributes', i, {}) as IDataObject);
	if (Object.keys(updates).length === 0) {
		throw new NodeOperationError(this.getNode(), 'Add at least one attribute with a key', {
			itemIndex: i,
		});
	}
	const conversation = asObject(await wzApiRequest.call(this, 'GET', `/conversations/${id}`));
	const merged = { ...asObject(conversation.custom_attributes), ...updates };
	await wzApiRequest.call(this, 'POST', `/conversations/${id}/custom_attributes`, {
		body: { custom_attributes: merged },
	});
	return asObject(await wzApiRequest.call(this, 'GET', `/conversations/${id}`));
}

const NOTE_MAX_LENGTH = 10000;

/** Deal notes: add, list, change or delete (only the note's author or an administrator may change it). */
async function dealNote(
	this: IExecuteFunctions,
	i: number,
	operation: string,
): Promise<IDataObject | IDataObject[]> {
	const dealId = idParam.call(this, 'dealId', i);
	const base = `/crm/deals/${dealId}/notes`;
	if (operation === 'getNotes') return asArray(await wzApiRequest.call(this, 'GET', base));
	if (operation === 'deleteNote') {
		const noteId = idParam.call(this, 'noteId', i);
		await explainNoteRefusal.call(this, i, wzApiRequest.call(this, 'DELETE', `${base}/${noteId}`));
		return { deleted: true, id: noteId };
	}
	const content = String(this.getNodeParameter('content', i, '') ?? '');
	if (!content.trim()) {
		throw new NodeOperationError(this.getNode(), 'Enter the note text', { itemIndex: i });
	}
	if (content.length > NOTE_MAX_LENGTH) {
		throw new NodeOperationError(
			this.getNode(),
			`The note is ${content.length} characters; the limit is ${NOTE_MAX_LENGTH}`,
			{ itemIndex: i },
		);
	}
	if (operation === 'addNote') {
		return asObject(await wzApiRequest.call(this, 'POST', base, { body: { content } }));
	}
	const noteId = idParam.call(this, 'noteId', i);
	return asObject(
		await explainNoteRefusal.call(
			this,
			i,
			wzApiRequest.call(this, 'PATCH', `${base}/${noteId}`, { body: { content } }),
		),
	);
}

/** A 403 on someone else's note reads as a scope problem in the generic text: name the ownership rule. */
async function explainNoteRefusal<T>(
	this: IExecuteFunctions,
	i: number,
	request: Promise<T>,
): Promise<T> {
	try {
		return await request;
	} catch (error) {
		if (error instanceof NodeApiError && String(error.httpCode) === '403') {
			error.description =
				'A note can be changed or deleted only by the connection or person that wrote it, or by an administrator. A note written through an API key belongs to that key. This refusal also happens when the connection lacks the deals edit permission.';
		}
		throw errorForItem(this.getNode(), error, i);
	}
}

function productLineBody(fields: IDataObject): IDataObject {
	return compact({
		product_id: fields.productId,
		name: typeof fields.name === 'string' ? fields.name.trim() : fields.name,
		quantity: fields.quantity,
		unit_price: fields.unitPrice,
	});
}

/** Deal product lines. The server recalculates the deal value from its lines. */
async function dealProduct(
	this: IExecuteFunctions,
	i: number,
	operation: string,
): Promise<IDataObject | IDataObject[]> {
	const dealId = idParam.call(this, 'dealId', i);
	const base = `/crm/deals/${dealId}/products`;
	if (operation === 'getProducts') return asArray(await wzApiRequest.call(this, 'GET', base));
	if (operation === 'addProduct') {
		const productId = String(this.getNodeParameter('productId', i, '') ?? '');
		const fields = this.getNodeParameter('lineFields', i, {}) as IDataObject;
		const body = productLineBody({
			...fields,
			productId: productId ? pathId.call(this, productId, 'Product Name or ID') : undefined,
		});
		if (!body.product_id && (!body.name || body.unit_price === undefined)) {
			throw new NodeOperationError(
				this.getNode(),
				'Choose a product, or enter a name and unit price for a custom line',
				{ itemIndex: i },
			);
		}
		if (body.quantity === undefined) body.quantity = 1;
		return asObject(await wzApiRequest.call(this, 'POST', base, { body }));
	}
	const lineId = idParam.call(this, 'lineId', i);
	if (operation === 'deleteProduct') {
		await wzApiRequest.call(this, 'DELETE', `${base}/${lineId}`);
		return { deleted: true, id: lineId };
	}
	const fields = this.getNodeParameter('lineUpdateFields', i, {}) as IDataObject;
	const body = productLineBody({
		...fields,
		productId: fields.productId ? pathId.call(this, fields.productId, 'Product Name or ID') : undefined,
	});
	if (Object.keys(body).length === 0) {
		throw new NodeOperationError(this.getNode(), 'Enter at least one field to update', {
			itemIndex: i,
		});
	}
	return asObject(await wzApiRequest.call(this, 'PATCH', `${base}/${lineId}`, { body }));
}

/** Lowercase label titles from a text field ("a, b") or a picker / expression list. */
function labelsInput(this: IExecuteFunctions, i: number, allowEmpty = false): string[] {
	const raw = this.getNodeParameter('labels', i, '') as unknown;
	const parts = (Array.isArray(raw) ? raw : [raw]).flatMap((value) =>
		value === null || value === undefined ? [] : String(value).split(','),
	);
	// Label titles are lowercase on the server.
	const labels = [
		...new Set(parts.map((label) => label.trim().toLowerCase()).filter((label) => label)),
	];
	if (labels.length === 0 && !allowEmpty) {
		throw new NodeOperationError(this.getNode(), 'Enter at least one label', { itemIndex: i });
	}
	return labels;
}

type LabelMode = 'add' | 'remove' | 'set';

/** The label endpoints replace the whole list, so add and remove read the current labels first. */
async function changeLabels(
	this: IExecuteFunctions,
	i: number,
	kind: 'contacts' | 'conversations',
	mode: LabelMode,
): Promise<IDataObject> {
	const id = idParam.call(this, kind === 'contacts' ? 'contactId' : 'conversationId', i);
	// Only a real true clears: an expression answering the text 'false' must never wipe labels.
	const clearAll = mode === 'set' && this.getNodeParameter('clearAll', i, false) === true;
	const wanted = clearAll ? [] : labelsInput.call(this, i);
	let labels = wanted;
	if (mode !== 'set') {
		const current = asArray(
			await wzApiRequest.call(this, 'GET', `/${kind}/${id}/labels`),
		).map(String);
		labels =
			mode === 'add'
				? [...new Set([...current, ...wanted])]
				: current.filter((label) => !wanted.includes(label.toLowerCase()));
	}
	const response = await wzApiRequest.call(this, 'POST', `/${kind}/${id}/labels`, {
		body: { labels },
	});
	return { labels: asArray(response) as unknown as string[] };
}

function approvedTemplates(inbox: IDataObject | undefined): WhatsAppTemplate[] {
	const templates = (inbox?.message_templates as WhatsAppTemplate[] | undefined) ?? [];
	return templates.filter((template) => String(template.status ?? '').toUpperCase() === 'APPROVED');
}

interface TemplateField {
	id: string;
	displayName: string;
}

function placeholdersOf(text: string): string[] {
	return [...new Set([...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]))];
}

function component(template: WhatsAppTemplate, type: string) {
	return template.components?.find((entry) => entry.type?.toUpperCase() === type);
}

/**
 * The fields a template needs, same set and ids as the Make app: header media URL or text,
 * every body placeholder (numbered or named), URL button variables and copy-code coupons.
 */
function templateFields(template: WhatsAppTemplate): TemplateField[] {
	const fields: TemplateField[] = [];
	const header = component(template, 'HEADER');
	const format = String(header?.format ?? '').toUpperCase();
	if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
		const kind = format.charAt(0) + format.slice(1).toLowerCase();
		fields.push({ id: 'header_media_url', displayName: `Header ${kind} URL` });
	} else if (format === 'TEXT' && (header?.text ?? '').includes('{')) {
		fields.push({ id: 'header_text', displayName: 'Header Text Variable' });
	}
	for (const placeholder of placeholdersOf(bodyText(template))) {
		fields.push({ id: `body_${placeholder}`, displayName: `Body Variable ${placeholder}` });
	}
	(component(template, 'BUTTONS')?.buttons ?? []).forEach((button, index) => {
		const type = String(button.type ?? '').toUpperCase();
		if (type === 'URL' && (button.url ?? '').includes('{')) {
			fields.push({ id: `button_url_${index + 1}`, displayName: `Button ${index + 1} URL Variable` });
		} else if (type === 'COPY_CODE') {
			fields.push({ id: `button_code_${index + 1}`, displayName: `Button ${index + 1} Coupon Code` });
		}
	});
	return fields;
}

/** Header, buttons and body values to the `processed_params` shape the send endpoint reads. */
function processedParams(
	template: WhatsAppTemplate,
	values: Record<string, string>,
	body: IDataObject,
): IDataObject {
	const out: IDataObject = {};
	if (Object.keys(body).length > 0) out.body = body;
	const format = String(component(template, 'HEADER')?.format ?? '').toUpperCase();
	if (values.header_media_url) {
		out.header = { media_url: values.header_media_url, media_type: format.toLowerCase() };
	} else if (values.header_text) {
		out.header = { '1': values.header_text };
	}
	const buttons = (component(template, 'BUTTONS')?.buttons ?? []).map((_, index) => {
		const url = values[`button_url_${index + 1}`];
		const code = values[`button_code_${index + 1}`];
		if (url) return { type: 'url', parameter: url };
		if (code) return { type: 'copy_code', parameter: code };
		return { type: 'none', parameter: '' };
	});
	if (buttons.some((button) => button.type !== 'none')) out.buttons = buttons;
	return out;
}

function bodyText(template: WhatsAppTemplate): string {
	const body = template.components?.find((component) => component.type?.toUpperCase() === 'BODY');
	return body?.text ?? '';
}

async function sendWhatsAppTemplate(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const inboxId = this.getNodeParameter('inboxId', i) as string;
	const contactId = idParam.call(this, 'contactId', i);
	const key = this.getNodeParameter('template', i) as string;
	const [name, language] = key.split('::');
	if (!name || !language) {
		throw new NodeOperationError(
			this.getNode(),
			"Choose a template from the 'Template Name or ID' list, or use the format template_name::language",
			{ itemIndex: i },
		);
	}

	const inbox = (await fetchInboxes.call(this)).find((entry) => String(entry.id) === String(inboxId));
	if (!inbox) {
		throw new NodeOperationError(
			this.getNode(),
			`Inbox ${inboxId} was not found. Choose an inbox from the 'WhatsApp Inbox Name or ID' list.`,
			{ itemIndex: i },
		);
	}
	const template = approvedTemplates(inbox).find(
		(entry) => entry.name === name && entry.language === language,
	);
	if (!template) {
		throw new NodeOperationError(
			this.getNode(),
			`No approved template "${name}" (${language}) in this inbox. Choose a template from the 'Template Name or ID' list, or check that it is approved in WhatsApp Manager.`,
			{ itemIndex: i },
		);
	}

	const text = bodyText(template);
	const placeholders = placeholdersOf(text);
	const mapper = this.getNodeParameter('templateFields', i, {}) as IDataObject;
	const values: Record<string, string> = {};
	for (const [id, value] of Object.entries((mapper.value as IDataObject | null) ?? {})) {
		if (value !== undefined && value !== null && String(value) !== '') values[id] = String(value);
	}

	// Expression-mapped templates have no fields to fill: positional values replace the body fields.
	const entries = (this.getNodeParameter('bodyVariables.values', i, []) as IDataObject[]).map(
		(entry) => String(entry.value ?? ''),
	);
	if (entries.length > 0) {
		if (entries.length !== placeholders.length) {
			throw new NodeOperationError(
				this.getNode(),
				`The template body has ${placeholders.length} variable(s) but ${entries.length} value(s) were given. Add one 'Body Variables' entry per placeholder, in order.`,
				{ itemIndex: i },
			);
		}
		placeholders.forEach((placeholder, index) => {
			values[`body_${placeholder}`] = entries[index];
		});
	}

	const missing = templateFields(template).filter((field) => !values[field.id]);
	if (missing.length > 0) {
		throw new NodeOperationError(
			this.getNode(),
			`Fill in these 'Template Fields': ${missing.map((field) => field.displayName).join(', ')}`,
			{ itemIndex: i },
		);
	}

	const processed: IDataObject = {};
	let content = text;
	for (const placeholder of placeholders) {
		const value = values[`body_${placeholder}`];
		processed[placeholder] = value;
		content = content.replace(new RegExp(`\\{\\{\\s*${placeholder}\\s*\\}\\}`, 'g'), () => value);
	}

	const templateParams: IDataObject = {
		name: template.name,
		category: template.category,
		language: template.language,
	};
	const params = processedParams(template, values, processed);
	if (Object.keys(params).length > 0) templateParams.processed_params = params;

	const body: IDataObject = {
		inbox_id: inboxId,
		contact_id: contactId,
		message: {
			// WebzzConnect stores `content` as the visible message, so send the rendered text.
			content: content || template.name,
			template_params: templateParams,
		},
	};
	const status = this.getNodeParameter('initialStatus', i, '') as string;
	if (status) body.status = status;
	const conversation = asObject(await wzApiRequest.call(this, 'POST', '/conversations', { body }));
	assertNotFailed.call(this, firstMessage(conversation), i);
	return conversation;
}

interface EmailTemplate {
	name?: string;
	subject?: string;
	source?: string;
	variables?: string[];
}

const EMAIL_INBOX_LABEL = 'Email Inbox Name or ID';

/**
 * The sendable email templates of an inbox. WebzzConnect sends only its own (`local`) templates, so
 * templates synced from a provider are left out. The inbox id is checked before it enters the path.
 */
async function fetchEmailTemplates(this: Ctx, inboxId: unknown): Promise<EmailTemplate[]> {
	const id = pathId.call(this, inboxId, EMAIL_INBOX_LABEL);
	const templates = asArray(
		await wzApiRequest.call(this, 'GET', `/inboxes/${id}/email_templates`),
	) as EmailTemplate[];
	return templates.filter((template) => (template.source ?? 'local') === 'local');
}

/**
 * A 403 on the email send says what the send needs. Sending to a contact takes the Reply permission
 * (conversations:reply) and reading that contact (contacts:view), in an inbox the connection may use.
 * insufficient_scope names the missing scopes in its WWW-Authenticate challenge; forbidden (a role
 * without the permission, or an inbox-limited key) does not say which, so the needs are listed.
 */
function emailSendForbidden(code: string, missingScopes: string[] | undefined): string | undefined {
	if (code === 'insufficient_scope') {
		const scopes = missingScopes?.length
			? missingScopes.join(', ')
			: 'conversations:reply and contacts:view';
		return `[403] This connection can't send this email: its access lacks ${scopes}. Add the missing scopes to the API key, or reconnect OAuth and approve them. Nothing was sent. (insufficient_scope)`;
	}
	if (code === 'forbidden') {
		return "[403] This connection can't send in this inbox. For a person or a virtual agent, its role needs Reply on Conversations and View on Contacts, plus access to this inbox. For an inbox-limited API key, add this inbox to the key. Nothing was sent. (forbidden)";
	}
	return undefined;
}

const isBlank = (value: unknown) =>
	value === undefined || value === null || String(value).trim() === '';

/**
 * The variable values to send: the name/value pairs when any are filled (an expression-mapped
 * template), otherwise the mapper's fields. Every variable must have a value, checked before any
 * request: the error names the variable, never a value.
 */
function emailTemplateValues(this: IExecuteFunctions, i: number): Record<string, string> {
	const empty = (name: string) =>
		new NodeOperationError(
			this.getNode(),
			`Variable '${name}' is empty. Every template variable needs a value. Nothing was sent for this item`,
			{ itemIndex: i },
		);
	const values: Record<string, string> = {};

	const pairs = (this.getNodeParameter('variables.values', i, []) as IDataObject[]).filter(
		(entry) => !isBlank(entry.name),
	);
	if (pairs.length > 0) {
		for (const entry of pairs) {
			const name = String(entry.name).trim();
			if (isBlank(entry.value)) throw empty(name);
			values[name] = String(entry.value);
		}
		return values;
	}

	const mapper = this.getNodeParameter('templateFields', i, {}) as IDataObject;
	const mapped = (mapper.value as IDataObject | null) ?? {};
	const schema = (mapper.schema as Array<{ id?: string }> | undefined) ?? [];
	const names = new Set([
		...schema.map((field) => String(field.id ?? '')).filter(Boolean),
		...Object.keys(mapped),
	]);
	for (const name of names) {
		if (isBlank(mapped[name])) throw empty(name);
		values[name] = String(mapped[name]);
	}
	return values;
}

async function sendEmailTemplate(this: IExecuteFunctions, i: number): Promise<IDataObject> {
	const inboxId = pathId.call(this, this.getNodeParameter('inboxId', i), EMAIL_INBOX_LABEL);
	const contactId = idParam.call(this, 'contactId', i);
	// A blank name is left to the server, which refuses it as template_not_found.
	const name = String(this.getNodeParameter('template', i) ?? '').trim();
	const values = emailTemplateValues.call(this, i);

	const body: IDataObject = {
		inbox_id: inboxId,
		contact_id: contactId,
		message: { template_params: { name, processed_params: { body: values } } },
	};
	const status = this.getNodeParameter('initialStatus', i, '') as string;
	if (status) body.status = status;

	// The server decides everything else (template, variables, email address, permission, tenant):
	// its refusals pass through, and an id it can't see reads as not found.
	try {
		return asObject(await wzRawRequest.call(this, 'POST', '/conversations', { body }));
	} catch (error) {
		const info = readErrorInfo(error);
		// Other coded 403s (e.g. feature_disabled: the plan) keep their own message below.
		const code = String(info.body?.error_code ?? info.body?.error ?? '') || 'forbidden';
		const forbidden =
			info.status === 403 ? emailSendForbidden(code, info.missingScopes) : undefined;
		if (forbidden) {
			const apiError = new NodeApiError(this.getNode(), error as JsonObject, {
				message: forbidden,
				httpCode: '403',
				itemIndex: i,
			});
			apiError.description = `WebzzConnect answered: ${info.message}`;
			throw apiError;
		}
		if (info.status === 404) {
			throw new NodeApiError(this.getNode(), error as JsonObject, {
				message:
					'Not found: check the inbox, contact and template IDs belong to this account. Nothing was sent',
				httpCode: '404',
				itemIndex: i,
			});
		}
		return handleApiError.call(this, error);
	}
}

/** The Simplify mapping of a read operation, or undefined when the operation has none. */
function simplifierFor(
	resource: string,
	operation: string,
): ((record: IDataObject) => IDataObject) | undefined {
	if (operation !== 'get' && operation !== 'search' && operation !== 'getAll') return undefined;
	if (resource === 'contact' && operation !== 'getAll') return simplifyContact;
	if (resource === 'deal' && operation !== 'getAll') return simplifyDeal;
	if (resource === 'conversation' && operation !== 'search') return simplifyConversation;
	return undefined;
}

/** A link to the record in the WebzzConnect app, for the resource locator lists. */
async function appUrl(this: ILoadOptionsFunctions, path: string): Promise<string> {
	return `${BASE_URL}/app/accounts/${await getAccountId.call(this)}/${path}`;
}

function nextPage(page: number, more: boolean): string | undefined {
	return more ? String(page + 1) : undefined;
}

function pageOf(paginationToken?: string): number {
	const page = Number(paginationToken);
	return Number.isInteger(page) && page > 0 ? page : 1;
}

export class WebzzConnect implements INodeType {
	// Programmatic style: Create or Update chains several dependent calls (search, match, patch or
	// create, retry), the WhatsApp template send renders the message from inbox data, and every
	// output has internal wz_ keys removed, none of which fits declarative routing.
	description: INodeTypeDescription = {
		displayName: 'WebzzConnect',
		name: 'webzzConnect',
		icon: { light: 'file:webzzconnect.svg', dark: 'file:webzzconnect.dark.svg' },
		group: ['transform'],
		// 1.1: label fields pick from the account's labels; version 1 keeps the text field.
		// 1.2: record IDs are picked from searchable lists, the deal owner from the account's people,
		// and read operations have Simplify. Older versions keep their text fields and raw output.
		version: [1, 1.1, 1.2],
		defaultVersion: 1.2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Work with contacts, deals, conversations, WhatsApp templates and email templates in WebzzConnect',
		defaults: { name: 'WebzzConnect' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'webzzConnectApi',
				required: true,
				displayOptions: { show: { authentication: ['apiKey'] } },
			},
			{
				name: 'webzzConnectOAuth2Api',
				required: true,
				displayOptions: { show: { authentication: ['oAuth2'] } },
			},
		],
		properties: [
			authenticationProperty,
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Connection', value: 'connection' },
					{ name: 'Contact', value: 'contact' },
					{ name: 'Conversation', value: 'conversation' },
					{ name: 'Deal', value: 'deal' },
					{ name: 'Email Template', value: 'emailTemplate' },
					{ name: 'WhatsApp Template', value: 'whatsAppTemplate' },
				],
				default: 'contact',
			},
			...connectionOperations,
			...contactOperations,
			...contactFields,
			...dealOperations,
			...dealFields,
			...conversationOperations,
			...conversationFields,
			...whatsAppTemplateOperations,
			...whatsAppTemplateFields,
			...emailTemplateOperations,
			...emailTemplateFields,
		],
	};

	methods = {
		listSearch: {
			/** Contacts by name, email or phone (the search endpoint), or all contacts without a filter. */
			async searchContacts(
				this: ILoadOptionsFunctions,
				filter?: string,
				paginationToken?: string,
			): Promise<INodeListSearchResult> {
				const page = pageOf(paginationToken);
				const query = String(filter ?? '').trim();
				const response = query
					? await wzApiRequest.call(this, 'GET', '/contacts/search', { qs: { q: query, page } })
					: await wzApiRequest.call(this, 'GET', '/contacts', { qs: { page } });
				const contacts = asArray(response);
				const hasMore = asObject(asObject(response).meta).has_more;
				const more =
					typeof hasMore === 'boolean' ? hasMore : contacts.length >= CONTACTS_PAGE_SIZE;
				const base = await appUrl.call(this, 'contacts');
				const results: INodeListSearchItems[] = contacts.map((contact) => {
					const detail = contact.phone_number || contact.email || `#${String(contact.id)}`;
					return {
						name: `${String(contact.name ?? '')} (${String(detail)})`.trim(),
						value: String(contact.id),
						url: `${base}/${String(contact.id)}`,
					};
				});
				return { results, paginationToken: nextPage(page, more) };
			},

			/** Deals by title or contact name. */
			async searchDeals(
				this: ILoadOptionsFunctions,
				filter?: string,
				paginationToken?: string,
			): Promise<INodeListSearchResult> {
				const page = pageOf(paginationToken);
				const query = String(filter ?? '').trim();
				const deals = asArray(
					await wzApiRequest.call(this, 'GET', '/crm/deals', {
						qs: query ? { q: query, page } : { page },
					}),
				);
				const results: INodeListSearchItems[] = deals.map((deal) => {
					const contactName = String(asObject(deal.contact).name ?? '');
					return {
						name: contactName ? `${String(deal.title)} · ${contactName}` : String(deal.title),
						value: String(deal.id),
					};
				});
				return { results, paginationToken: nextPage(page, deals.length >= PAGE_SIZE) };
			},

			/**
			 * By text, the conversations of the first matching contacts (newest activity first, no
			 * further pages). Digits are also tried as a conversation number, listed first (a phone
			 * typed as digits still finds its contact). Without a filter, all conversations page by page.
			 */
			async searchConversations(
				this: ILoadOptionsFunctions,
				filter?: string,
				paginationToken?: string,
			): Promise<INodeListSearchResult> {
				const query = String(filter ?? '').trim();
				const base = await appUrl.call(this, 'conversations');
				const item = (conversation: IDataObject): INodeListSearchItems => {
					const contactName = String(asObject(asObject(conversation.meta).sender).name ?? '');
					return {
						name: [`#${String(conversation.id)}`, contactName, String(conversation.status ?? '')]
							.filter((part) => part)
							.join(' · '),
						value: String(conversation.id),
						url: `${base}/${String(conversation.id)}`,
					};
				};
				if (query) {
					const direct: IDataObject[] = [];
					if (/^\d+$/.test(query)) {
						try {
							const conversation = asObject(
								await wzRawRequest.call(this, 'GET', `/conversations/${query}`),
							);
							if (conversation.id !== undefined) direct.push(conversation);
						} catch (error) {
							if (readErrorInfo(error).status !== 404) handleApiError.call(this, error);
						}
					}
					const contacts = asArray(
						await wzApiRequest.call(this, 'GET', '/contacts/search', { qs: { q: query, page: 1 } }),
					).slice(0, CONTACTS_SEARCHED_FOR_CONVERSATIONS);
					const lists = await Promise.all(
						contacts.map(async (contact) =>
							asArray(
								await wzApiRequest.call(
									this,
									'GET',
									`/contacts/${pathId.call(this, contact.id)}/conversations`,
								),
							),
						),
					);
					const seen = new Set(direct.map((conversation) => String(conversation.id)));
					const byContact = lists
						.flat()
						.filter((conversation) => {
							const id = String(conversation.id);
							if (seen.has(id)) return false;
							seen.add(id);
							return true;
						})
						.sort((a, b) => Number(b.last_activity_at ?? 0) - Number(a.last_activity_at ?? 0));
					return { results: [...direct, ...byContact].map(item) };
				}
				const page = pageOf(paginationToken);
				const response = await wzApiRequest.call(this, 'GET', '/conversations', {
					qs: { status: 'all', page },
				});
				const conversations = asArray(asObject(response).data ?? response);
				return {
					results: conversations.map(item),
					paginationToken: nextPage(page, conversations.length >= PAGE_SIZE),
				};
			},
		},

		resourceMapping: {
			async getTemplateFields(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
				const inboxId = this.getCurrentNodeParameter('inboxId') as string | undefined;
				const key = String(this.getCurrentNodeParameter('template') ?? '');
				const [name, language] = key.split('::');
				if (!inboxId || !name || !language) return { fields: [] };
				const inbox = (await fetchInboxes.call(this)).find(
					(entry) => String(entry.id) === String(inboxId),
				);
				const template = approvedTemplates(inbox).find(
					(entry) => entry.name === name && entry.language === language,
				);
				if (!template) return { fields: [] };
				return {
					fields: templateFields(template).map((field) => ({
						id: field.id,
						displayName: field.displayName,
						required: true,
						defaultMatch: false,
						canBeUsedToMatch: false,
						display: true,
						type: 'string',
					})),
				};
			},

			async getEmailTemplateFields(this: ILoadOptionsFunctions): Promise<ResourceMapperFields> {
				const inboxId = this.getCurrentNodeParameter('inboxId');
				const name = String(this.getCurrentNodeParameter('template') ?? '');
				if (isBlank(inboxId) || !name) return { fields: [] };
				const template = (await fetchEmailTemplates.call(this, inboxId)).find(
					(entry) => entry.name === name,
				);
				return {
					fields: (template?.variables ?? []).map((variable) => ({
						id: variable,
						displayName: variable,
						required: true,
						defaultMatch: false,
						canBeUsedToMatch: false,
						display: true,
						type: 'string',
					})),
				};
			},
		},

		loadOptions: {
			async getLabels(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const labels = asArray(await wzApiRequest.call(this, 'GET', '/labels'));
				return labels
					.map((label) => String(label.title))
					.sort((a, b) => a.localeCompare(b))
					.map((title) => ({ name: title, value: title }));
			},

			async getProducts(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const products = asArray(await wzApiRequest.call(this, 'GET', '/crm/products'));
				return [
					{ name: 'None (Custom Line)', value: '' },
					...products.map((product) => ({
						name: String(product.name),
						value: String(product.id),
					})),
				];
			},

			async getPipelines(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const pipelines = asArray(await wzApiRequest.call(this, 'GET', '/crm/pipelines'));
				return [
					{ name: 'Default', value: '' },
					...pipelines.map((pipeline) => ({
						name: String(pipeline.name),
						value: String(pipeline.id),
					})),
				];
			},

			async getStages(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const selected = (this.getCurrentNodeParameter('pipelineId') ||
					this.getCurrentNodeParameter('filters.pipelineId') ||
					'') as string;
				const pipelines = asArray(await wzApiRequest.call(this, 'GET', '/crm/pipelines'));
				const options: INodePropertyOptions[] = [{ name: 'Default', value: '' }];
				for (const pipeline of pipelines) {
					if (selected && String(pipeline.id) !== String(selected)) continue;
					const stages = (pipeline.stages as IDataObject[] | undefined) ?? [];
					for (const stage of stages) {
						const kind = stage.kind && stage.kind !== 'open' ? ` (${String(stage.kind)})` : '';
						const prefix = selected ? '' : `${String(pipeline.name)} / `;
						options.push({
							name: `${prefix}${String(stage.name)}${kind}`,
							value: String(stage.id),
						});
					}
				}
				return options;
			},

			async getLostReasons(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const reasons = asArray(await wzApiRequest.call(this, 'GET', '/crm/lost_reasons'));
				return [
					{ name: 'None', value: '' },
					...reasons.map((reason) => ({ name: String(reason.name), value: String(reason.id) })),
				];
			},

			async getInboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxes = await fetchInboxes.call(this);
				return inboxes.map((inbox) => ({ name: String(inbox.name), value: String(inbox.id) }));
			},

			async getAgents(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxId = this.getCurrentNodeParameter('inboxId') as string | undefined;
				if (!inboxId) return [];
				const agents = asArray(
					await wzApiRequest.call(this, 'GET', '/assignable_agents', {
						qs: { 'inbox_ids[]': pathId.call(this, inboxId), include_agent_bots: 1 },
					}),
				);
				// A person keeps the bare id (saved workflows still match); a virtual agent is typed.
				return agents.map((agent) =>
					agent.assignee_type === 'AgentBot'
						? { name: `${String(agent.name)} (Virtual Agent)`, value: `AgentBot:${String(agent.id)}` }
						: {
								name: String(agent.available_name ?? agent.name ?? agent.email),
								value: String(agent.id),
							},
				);
			},

			/** People of the account, for the deal owner. */
			async getOwners(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const agents = asArray(await wzApiRequest.call(this, 'GET', '/agents'));
				return agents.map((agent) => ({
					name: String(agent.available_name ?? agent.name ?? agent.email),
					value: String(agent.id),
				}));
			},

			async getTeams(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const teams = asArray(await wzApiRequest.call(this, 'GET', '/teams'));
				return teams.map((team) => ({ name: String(team.name), value: String(team.id) }));
			},

			async getWhatsAppInboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxes = await fetchInboxes.call(this);
				return inboxes
					.filter((inbox) => inbox.channel_type === 'Channel::Whatsapp')
					.map((inbox) => ({ name: String(inbox.name), value: String(inbox.id) }));
			},

			async getEmailInboxes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxes = await fetchInboxes.call(this);
				return inboxes
					.filter((inbox) => inbox.channel_type === 'Channel::Email')
					.map((inbox) => ({ name: String(inbox.name), value: String(inbox.id) }));
			},

			async getEmailTemplates(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxId = this.getCurrentNodeParameter('inboxId');
				if (isBlank(inboxId)) return [];
				return (await fetchEmailTemplates.call(this, inboxId)).map((template) => ({
					name: String(template.name),
					value: String(template.name),
					description: template.subject ? String(template.subject).slice(0, 200) : undefined,
				}));
			},

			async getWhatsAppTemplates(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const inboxId = this.getCurrentNodeParameter('inboxId') as string | undefined;
				if (!inboxId) return [];
				const inbox = (await fetchInboxes.call(this)).find(
					(entry) => String(entry.id) === String(inboxId),
				);
				return approvedTemplates(inbox).map((template) => ({
					name: `${String(template.name)} (${String(template.language)})`,
					value: `${String(template.name)}::${String(template.language)}`,
					description: bodyText(template).slice(0, 200),
				}));
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		// Simplify exists from 1.2; older versions always return the raw data.
		const simplifier =
			this.getNode().typeVersion >= 1.2 ? simplifierFor(resource, operation) : undefined;

		for (let i = 0; i < items.length; i++) {
			try {
				let result: IDataObject | IDataObject[] = {};

				if (resource === 'connection') {
					const { kind, account, virtual_agent, user } = await getConnectionInfo.call(this);
					result = { kind, account, virtual_agent, user };
				} else if (resource === 'contact') {
					if (operation === 'create') {
						const fields = {
							name: this.getNodeParameter('name', i, '') as string,
							email: this.getNodeParameter('email', i, '') as string,
							phoneNumber: this.getNodeParameter('phoneNumber', i, '') as string,
							...(this.getNodeParameter('additionalFields', i, {}) as IDataObject),
						};
						result = unwrapContact(
							await wzApiRequest.call(this, 'POST', '/contacts', { body: contactBody(fields) }),
						);
					} else if (operation === 'createOrUpdate') {
						result = await createOrUpdateContact.call(this, i);
					} else if (operation === 'update') {
						const id = idParam.call(this, 'contactId', i);
						const fields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
						result = unwrapContact(
							await wzApiRequest.call(this, 'PATCH', `/contacts/${id}`, {
								body: contactBody(fields),
							}),
						);
					} else if (operation === 'get') {
						const id = idParam.call(this, 'contactId', i);
						result = unwrapContact(await wzApiRequest.call(this, 'GET', `/contacts/${id}`));
					} else if (operation === 'addLabels') {
						result = await changeLabels.call(this, i, 'contacts', 'add');
					} else if (operation === 'removeLabels') {
						result = await changeLabels.call(this, i, 'contacts', 'remove');
					} else if (operation === 'search') {
						const query = this.getNodeParameter('query', i) as string;
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const limit = returnAll ? 0 : (this.getNodeParameter('limit', i) as number);
						result = await wzPaginate.call(this, '/contacts/search', {
							qs: { q: query },
							returnAll,
							limit,
							pageSize: 100,
							extract: asArray,
							hasMore: (response) => asObject(asObject(response).meta).has_more === true,
						});
					}
				} else if (resource === 'deal') {
					if (operation === 'create') {
						const fields = this.getNodeParameter('additionalFields', i, {}) as IDataObject;
						const body = dealBody({ ...fields, title: this.getNodeParameter('title', i) });
						body.contact_id = idParam.call(this, 'contactId', i);
						const pipelineId = this.getNodeParameter('pipelineId', i, '') as string;
						const stageId = this.getNodeParameter('stageId', i, '') as string;
						if (pipelineId) body.pipeline_id = pipelineId;
						if (stageId) body.stage_id = stageId;
						result = asObject(await wzApiRequest.call(this, 'POST', '/crm/deals', { body }));
					} else if (operation === 'update') {
						const id = idParam.call(this, 'dealId', i);
						const fields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
						result = asObject(
							await wzApiRequest.call(this, 'PATCH', `/crm/deals/${id}`, {
								body: dealBody(fields),
							}),
						);
					} else if (operation === 'moveStage') {
						const id = idParam.call(this, 'dealId', i);
						const stageId = this.getNodeParameter('stageId', i) as string;
						if (!stageId) {
							throw new NodeOperationError(this.getNode(), 'Choose the stage to move the deal to', {
								itemIndex: i,
							});
						}
						const options = this.getNodeParameter('moveOptions', i, {}) as IDataObject;
						const body = compact({
							stage_id: stageId,
							lost_reason_id: options.lostReasonId,
							lost_note: options.lostNote,
						});
						result = asObject(
							await wzApiRequest.call(this, 'POST', `/crm/deals/${id}/move`, { body }),
						);
					} else if (operation === 'get') {
						const id = idParam.call(this, 'dealId', i);
						result = asObject(await wzApiRequest.call(this, 'GET', `/crm/deals/${id}`));
					} else if (['addNote', 'getNotes', 'updateNote', 'deleteNote'].includes(operation)) {
						result = await dealNote.call(this, i, operation);
					} else if (
						['addProduct', 'getProducts', 'updateProduct', 'deleteProduct'].includes(operation)
					) {
						result = await dealProduct.call(this, i, operation);
					} else if (operation === 'search') {
						const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const limit = returnAll ? 0 : (this.getNodeParameter('limit', i) as number);
						result = await wzPaginate.call(this, '/crm/deals', {
							qs: compact({
								q: filters.q,
								contact_id: filters.contactId,
								pipeline_id: filters.pipelineId,
								stage_id: filters.stageId,
								owner_id: filters.ownerId,
								status: filters.status,
							}),
							returnAll,
							limit,
							pageSize: 25,
							extract: asArray,
						});
					}
				} else if (resource === 'conversation') {
					if (operation === 'create') {
						const content = this.getNodeParameter('content', i, '') as string;
						const body: IDataObject = {
							inbox_id: this.getNodeParameter('inboxId', i) as string,
							contact_id: idParam.call(this, 'contactId', i),
						};
						if (content) body.message = { content };
						const status = this.getNodeParameter('initialStatus', i, '') as string;
						if (status) body.status = status;
						result = asObject(await wzApiRequest.call(this, 'POST', '/conversations', { body }));
						// Without a message the answer's messages[0] is an older one: nothing was sent now.
						if (content) assertNotFailed.call(this, firstMessage(result), i);
					} else if (operation === 'sendMessage') {
						result = await sendConversationMessage.call(this, i);
					} else if (operation === 'get') {
						const id = idParam.call(this, 'conversationId', i);
						result = asObject(await wzApiRequest.call(this, 'GET', `/conversations/${id}`));
					} else if (operation === 'assign') {
						result = await assignConversation.call(this, i);
					} else if (operation === 'unassign') {
						result = await unassignConversation.call(this, i);
					} else if (operation === 'updateStatus') {
						result = await updateConversationStatus.call(this, i);
					} else if (operation === 'setCustomAttributes') {
						result = await setCustomAttributes.call(this, i);
					} else if (operation === 'addLabels') {
						result = await changeLabels.call(this, i, 'conversations', 'add');
					} else if (operation === 'removeLabels') {
						result = await changeLabels.call(this, i, 'conversations', 'remove');
					} else if (operation === 'setLabels') {
						result = await changeLabels.call(this, i, 'conversations', 'set');
					} else if (operation === 'getAll') {
						const filters = this.getNodeParameter('filters', i, {}) as IDataObject;
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const limit = returnAll ? 0 : (this.getNodeParameter('limit', i) as number);
						result = await wzPaginate.call(this, '/conversations', {
							qs: compact({
								status: (filters.status as string) || 'open',
								inbox_id: filters.inboxId,
								agent_id: filters.agentId
									? pathId.call(this, filters.agentId, 'Virtual Agent ID')
									: undefined,
							}),
							returnAll,
							limit,
							pageSize: 25,
							extract: (response) => asArray(asObject(response).data ?? response),
						});
					}
				} else if (resource === 'whatsAppTemplate' && operation === 'send') {
					result = await sendWhatsAppTemplate.call(this, i);
				} else if (resource === 'emailTemplate' && operation === 'send') {
					result = await sendEmailTemplate.call(this, i);
				}

				let cleaned = stripInternalKeys(result);
				if (simplifier && this.getNodeParameter('simplify', i, false) === true) {
					cleaned = Array.isArray(cleaned)
						? cleaned.map((record) => simplifier(record))
						: simplifier(cleaned);
				}
				const executionData = this.helpers.constructExecutionMetaData(
					this.helpers.returnJsonArray(cleaned),
					{ itemData: { item: i } },
				);
				returnData.push(...executionData);
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				throw errorForItem(this.getNode(), error, i);
			}
		}

		return [returnData];
	}
}
