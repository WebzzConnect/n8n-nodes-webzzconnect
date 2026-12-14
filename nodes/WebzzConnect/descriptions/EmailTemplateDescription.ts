import type { INodeProperties } from 'n8n-workflow';

import { STATUS_ON_SEND } from './ConversationDescription';
import { idField } from './Locators';

const show = (operations: string[]) => ({ resource: ['emailTemplate'], operation: operations });

/** How to fill a variable. Values are n8n expressions: n8n evaluates a pasted {{ }} itself. */
export const EMAIL_VARIABLES_NOTICE =
	"Fill each variable with an n8n expression, from the trigger or from the contact, with a fallback for an empty value: {{ $json.contact.name || 'there' }}, or after a Get Contact step, {{ $('Get Contact').item.json.name || 'there' }}. The {{contact.name}} syntax is for the WebzzConnect API and MCP, not for n8n fields. WebzzConnect renders each value as a template against the contact, inbox, account and sender, so prefer the contact's own fields over raw form answers from the trigger.";

export const emailTemplateOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['emailTemplate'] } },
		options: [
			{
				name: 'Send',
				value: 'send',
				description: "Send an inbox's email template to a contact",
				action: 'Send email template',
			},
		],
		default: 'send',
	},
];

export const emailTemplateFields: INodeProperties[] = [
	{
		displayName: 'Email Inbox Name or ID',
		name: 'inboxId',
		type: 'options',
		required: true,
		typeOptions: { loadOptionsMethod: 'getEmailInboxes' },
		default: '',
		displayOptions: { show: show(['send']) },
		description:
			'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
	},
	...idField({
		displayName: 'Contact ID',
		name: 'contactId',
		searchListMethod: 'searchContacts',
		show: show(['send']),
		description: 'The contact must have an email address',
	}),
	{
		displayName: 'Status',
		name: 'initialStatus',
		type: 'options',
		options: [
			{ name: 'Default', value: '' },
			{ name: 'Open', value: 'open' },
			{ name: 'Resolved', value: 'resolved' },
		],
		default: '',
		displayOptions: { show: show(['send']) },
		description: STATUS_ON_SEND,
	},
	{
		displayName: 'Template Name or ID',
		name: 'template',
		type: 'options',
		required: true,
		typeOptions: { loadOptionsMethod: 'getEmailTemplates', loadOptionsDependsOn: ['inboxId'] },
		default: '',
		displayOptions: { show: show(['send']) },
		description:
			'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
		hint: "Email templates of the chosen inbox. For this field the ID is the template's name as written in WebzzConnect, e.g. welcome_email",
	},
	{
		displayName: EMAIL_VARIABLES_NOTICE,
		name: 'variablesNotice',
		type: 'notice',
		default: '',
		displayOptions: { show: show(['send']) },
	},
	{
		displayName: 'Template Variables',
		name: 'templateFields',
		type: 'resourceMapper',
		noDataExpression: true,
		default: { mappingMode: 'defineBelow', value: null },
		displayOptions: { show: show(['send']) },
		typeOptions: {
			loadOptionsDependsOn: ['inboxId', 'template'],
			resourceMapper: {
				resourceMapperMethod: 'getEmailTemplateFields',
				mode: 'add',
				fieldWords: { singular: 'variable', plural: 'variables' },
				addAllFields: true,
				multiKeyMatch: false,
				supportAutoMap: false,
			},
		},
		description:
			'One field per variable of the chosen template. Every variable needs a value, or the item fails and nothing is sent.',
	},
	{
		displayName: 'Variables (Expression-Mapped Template)',
		name: 'variables',
		type: 'fixedCollection',
		typeOptions: { multipleValues: true },
		placeholder: 'Add Variable',
		default: {},
		displayOptions: { show: show(['send']) },
		description:
			"Only needed when the template is set by an expression and 'Template Variables' cannot load. One entry per template variable: its name as written in the template and its value. When filled, these replace 'Template Variables'.",
		options: [
			{
				displayName: 'Variable',
				name: 'values',
				values: [
					{
						displayName: 'Name',
						name: 'name',
						type: 'string',
						default: '',
						placeholder: 'e.g. first_name',
					},
					{ displayName: 'Value', name: 'value', type: 'string', default: '' },
				],
			},
		],
	},
];
