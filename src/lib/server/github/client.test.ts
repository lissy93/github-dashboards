import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/server/env', () => ({
	config: {
		GITHUB_TOKEN: 'pat',
		GITHUB_API: 'https://api.github.com',
		GITHUB_GRAPHQL: 'https://api.github.com/graphql',
		GITHUB_APP_ID: '',
		GITHUB_APP_PRIVATE_KEY: '',
		GITHUB_APP_INSTALLATION_ID: ''
	}
}));

const { paginate, rest } = await import('$lib/server/github/client');
const { withToken } = await import('$lib/server/auth/context');

afterEach(() => vi.unstubAllGlobals());

const rejectEveryToken = () =>
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response('{"message":"Bad credentials"}', { status: 401 }))
	);

describe('a token GitHub rejects', () => {
	it('reads as an expired sign-in when it is the viewer token', async () => {
		rejectEveryToken();
		await expect(withToken('revoked', () => rest('/user'))).rejects.toMatchObject({
			code: 'session_expired',
			status: 401
		});
	});

	it('stays unauthorized on the shared app token, which is not the viewer to blame', async () => {
		rejectEveryToken();
		await expect(rest('/user')).rejects.toMatchObject({ code: 'unauthorized' });
	});
});

type Row = { id: number };
type Served = { ids: number[]; next: string | null } | 'fail';

// Serve GraphQL pages keyed by the requested cursor, where 'fail' answers with an error
const serve = (pages: Record<string, Served>) => {
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const { variables } = JSON.parse(String(init.body));
		const served = pages[variables.cursor ?? 'start'];
		if (served === 'fail') return Response.json({ errors: [{ message: 'Something went wrong' }] });
		const pageInfo = { hasNextPage: served.next !== null, endCursor: served.next };
		return Response.json({ data: { list: { nodes: served.ids.map((id) => ({ id })), pageInfo } } });
	});
	vi.stubGlobal('fetch', fetch);
	return fetch;
};

const walk = (options: { maxPages: number; deadline?: number; keepPartial?: boolean }) =>
	paginate<
		Row,
		{ list: { nodes: Row[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } }
	>('query Walk($cursor: String) { list }', {}, (data) => data.list, options);

const ids = (rows: Row[]) => rows.map((row) => row.id);

describe('paginate', () => {
	it('keeps the pages before a failed one when asked, resuming from where it broke', async () => {
		serve({ start: { ids: [1, 2], next: 'a' }, a: { ids: [3], next: 'b' }, b: 'fail' });
		const result = await walk({ maxPages: 10, keepPartial: true });
		expect(ids(result.nodes)).toEqual([1, 2, 3]);
		expect(result).toMatchObject({ cursor: 'b', complete: false });
	});

	it('still throws when the first page fails, since there is nothing to keep', async () => {
		serve({ start: 'fail' });
		await expect(walk({ maxPages: 10, keepPartial: true })).rejects.toMatchObject({
			code: 'upstream'
		});
	});

	it('throws on a failed later page unless partial results were asked for', async () => {
		serve({ start: { ids: [1], next: 'a' }, a: 'fail' });
		await expect(walk({ maxPages: 10 })).rejects.toMatchObject({ code: 'upstream' });
	});

	it('stops starting pages once the deadline passes, but always fetches the first', async () => {
		const fetch = serve({ start: { ids: [1, 2], next: 'a' }, a: { ids: [3], next: null } });
		const result = await walk({ maxPages: 10, deadline: Date.now() - 1 });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(ids(result.nodes)).toEqual([1, 2]);
		expect(result).toMatchObject({ cursor: 'a', complete: false });
	});

	it('walks to the end when the deadline is far off', async () => {
		serve({ start: { ids: [1, 2], next: 'a' }, a: { ids: [3], next: null } });
		const result = await walk({ maxPages: 10, deadline: Date.now() + 60000 });
		expect(ids(result.nodes)).toEqual([1, 2, 3]);
		expect(result).toMatchObject({ cursor: null, complete: true });
	});
});
