import { expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';
import Login from '../+page.svelte';

vi.mock('$app/state', () => ({ page: { url: new URL('https://example.test/login') } }));

function enter(id: string, value: string) {
	const input = document.getElementById(id) as HTMLInputElement;
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	return input;
}

it.each(['012 345', '012-345'])('submits a grouped authenticator code (%s) from the login form', async (code) => {
	const post = vi.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ twoFactorRequired: true }))
		.mockResolvedValueOnce(Response.json({ message: 'Invalid authentication code' }, { status: 401 }));
	vi.stubGlobal('fetch', post);
	const app = mount(Login, { target: document.body });
	try {
		enter('email', 'user@example.test');
		enter('password', 'test password');
		const form = document.querySelector('form')!;
		form.requestSubmit();
		await vi.waitFor(() => expect(document.getElementById('totp')).toBeTruthy());

		const field = enter('totp', code);
		expect(field.checkValidity()).toBe(true);
		expect(field.maxLength).toBe(-1);
		form.requestSubmit();

		await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toBe('Invalid authentication code'));
		expect(post).toHaveBeenCalledTimes(2);
		const [url, request] = post.mock.calls[1];
		expect(url).toBe('/api/auth/login');
		expect(JSON.parse(String(request?.body)).totp).toBe(code);
	} finally {
		await unmount(app);
		vi.unstubAllGlobals();
	}
});
