# Issue 622 Design Spec: Automatic Entra Redirect on Phone and Safari Page Load

- Status: Proposed
- Base commit: `f46e801aaf69ff25c645025d343e56998a118d86` (`origin/main`)
- Issue: `#622` (follow-up of `#606`)

## (a) Summary

On an iPhone or Mac Safari, a person must tap **Sign in** after 24 hours even when Entra still holds their session.
Safari blocks Entra's session cookie inside hidden frames, so quiet hidden renewal fails.
This change starts one full-page Entra redirect at page load for returning users on phones and Safari.
It also retries the refresh token once after a network blip.

## (b) Background

The portal runs an Entra browser auth provider at page load and during token renewal.
The React hook calls the provider on startup, on user clicks, and when an API request needs a fresh token.

| Term | Meaning |
|---|---|
| `initialize` | Startup method on the Entra provider that handles redirects and runs quiet renewal. |
| `renew` | Quiet renewal loop that tries cached token, forced refresh token, and hidden `ssoSilent`. |
| Last account name | The `username` of the last server-admitted account, stored in `localStorage` per `clientId`. |
| Redirect mark | A `sessionStorage` flag written right before an automatic redirect to stop redirect loops. |
| `notifySignIn` | Provider callback run by `usePortalAuth` only after `GET /api/auth/me` admits the user. |

## (c) Repro

A person signed in on an iPhone yesterday at 09:00 and opens a session link today at 09:30.

| Step | What happens | State after step |
|---|---|---|
| Earlier | User signed in yesterday; server admitted `alice@example.com` | MSAL holds `alice` with a 24-hour refresh token |
| 1 | User opens `/?session=sess-42` on iPhone Safari | `auth.loading` is `true`; URL holds `?session=sess-42` |
| 2 | `initialize` runs `acquireTokenSilent` (normal, then forced) | Refresh token is expired; both calls fail |
| 3 | `initialize` runs hidden `ssoSilent` in an iframe | Safari blocks the Entra cookie; Entra returns `login_required` |
| 4 | `initialize` returns no token; `usePortalAuth` rejects admission | **Sign in screen shows and waits for a tap (wrong)** |

A second scenario occurs when an open phone wakes up with a valid refresh token while the network is still starting.

| Step | What happens | State after step |
|---|---|---|
| 1 | Normal `acquireTokenSilent` fails with `no_network_connectivity` | `networkFailure` is `true` |
| 2 | Forced `acquireTokenSilent` fails with `no_network_connectivity` | `networkFailure` is `true` |
| 3 | Network returns; `ssoSilent` reaches Entra without the Safari cookie | Entra returns `login_required` |
| 4 | `renew` treats `login_required` as final and returns `null` | **Sign in again bar shows despite a valid refresh token (wrong)** |

## (d) Why it happens

Two gaps cause these extra taps.
First, `initialize` never starts a full-page redirect when quiet renewal ends with no token, so Safari users always fall through to the sign-in screen.
Second, `App.jsx` stashes `?session=` deep links only after `auth.loading` turns `false`, so an automatic redirect during `initialize` would lose the link unless stashed first.
Third, when `ssoSilent` returns `login_required` after an earlier network failure, `renew` exits without retrying `acquireTokenSilent` now that the network is reachable.

See the **Source References** table below for pinned file and line locations.

## (e) The fix

At page load on a phone or Safari, a returning user gets one full-page redirect after a definite lack of sign-in.
If `ssoSilent` returns `login_required` after an earlier network error, `renew` retries `acquireTokenSilent` once inside the same 30-second deadline.

### Trace 1: Next morning on iPhone with a session link

| Step | What happens | State after step |
|---|---|---|
| Earlier | Yesterday's admitted sign-in saved `alice@example.com` in `localStorage` | `lastAccount` is `alice@example.com` |
| 1 | User opens `/?session=sess-42` on iPhone Safari | `hadRedirectMark` is `false`; `hadAddressError` is `false` |
| 2 | Quiet renewal (`silent`, `forceRefresh`, `ssoSilent`) fails with `login_required` | `accessToken` is `null`; not timed out, not network failure |
| 3 | **Provider writes redirect mark, stashes `?session=sess-42`, and calls `loginRedirect` with `loginHint: "alice@example.com"`** | `sessionStorage` holds redirect mark and deep-link stash |
| 4 | Entra recognizes the top-level cookie and redirects back to `/` | `handleRedirectPromise` returns `alice` and a fresh token |
| 5 | `GET /api/auth/me` admits `alice`; `notifySignIn` clears the mark and saves `alice@example.com` | **Workspace opens directly on `sess-42` with zero taps (right)** |

### Trace 2: Redirect returns empty or with an error

| Step | What happens | State after step |
|---|---|---|
| 1 | First page load writes the redirect mark and calls `loginRedirect` | Redirect count is `1`; mark is `"1"` |
| 2 | Browser returns without an account (or with `?error=` / `#error=` in URL) | `hadRedirectMark` or `hadAddressError` is `true` |
| 3 | **Provider clears the mark and skips automatic redirect** | Redirect count stays `1`; sign-in screen shows (right) |

### Trace 3: Phone wakes up after a network blip

| Step | What happens | State after step |
|---|---|---|
| 1 | Normal and forced `acquireTokenSilent` fail with `no_network_connectivity` | `hadNetworkFailure` is `true` |
| 2 | Network returns; `ssoSilent` returns `InteractionRequiredAuthError("login_required")` | `isLoginRequired` is `true` |
| 3 | **`renew` appends one `retryRefresh` step inside the same 30-second deadline** | Forced `acquireTokenSilent` returns a fresh token |
| 4 | `renew` returns the fresh token | **Workspace keeps running with no Sign in again bar (right)** |

If `retryRefresh` fails for any reason, `interactionRequired` remains `true` and `renew` returns `null`, matching existing behavior.

## (f) What the fix does not cover

- Entra policy prompts: if company policy requires MFA or a fresh password, Entra shows its own prompt during the redirect.
- Server-held sessions: keeping refresh tokens on the portal server would remove the 24-hour limit, but requires server changes.
- Sending prompts while sign-in is needed: tracked separately in issue `#619`.
- Real iPhone manual verification: a person verifies both examples on a physical iPhone after deploy.

## (g) Rejected alternatives

| Alternative | Why rejected |
|---|---|
| Auto-redirect every visitor on Safari, including first-time visitors | Breaks the sign-in landing screen for new users, breaks Sign out, and breaks existing test expectations. |
| Store a separate `signedOut` flag in addition to the last account name | Duplicates state and adds drift between Sign out and remembered login hint; one key carries all three rules. |
| Put redirect logic inside `use-portal-auth.js` | Grows the eager startup bundle, where neighbour PR `#634` leaves only 678 bytes of headroom. |
| Skip `ssoSilent` completely on Safari | Keeps `renew` identical across browsers and still detects when Safari allows cookies or cached tokens. |

## (h) Compatibility and risks

- **Zero breaking changes**: no SDK exports, API routes, CLI flags, env vars, events, or server state change.
- **Desktop Chrome and Edge unchanged**: `usesAutoRedirect` matches mobile UAs and Safari only; Chrome and Edge stay on quiet renewal and popups.
- **Mac Safari click unchanged**: `signIn` and `signOut` keep `isMobileBrowser()`, so manual Sign in on Mac Safari still uses a popup.
- **Open workspaces unchanged**: automatic redirect runs only inside `initialize()`; `getAccessToken()` and `resume()` never redirect.
- **Bundle size**: `use-portal-auth.js` changes one line (`notifySignIn(Boolean(result.interactive))`), keeping eager startup growth near zero.
- **Loop safety**: redirecting requires a verified `sessionStorage` write, top-level window, online status, no URL error, and no existing mark.
- **Storage safety**: `localStorage` stores only the plain `username` string under a `clientId`-scoped key, never tokens.

## (i) Rules relaxed for this change

None.

## What this adds

| Kind | Name | Scope |
|---|---|---|
| `localStorage` key | `pilotswarm.portal.lastAccount:<clientId>` | Stores only the last server-admitted `username` string; deleted first on Sign out. |
| `sessionStorage` key | `pilotswarm.portal.autoRedirect:<clientId>` | Loop-guard mark `"1"` written before automatic redirect and cleared on return or sign-in. |
| Optional callback arg | `provider.notifySignIn(interactive)` | Optional boolean flag (defaults to interactive when omitted); `false` skips `BroadcastChannel` post. |

No new flags, knobs, exports, routes, environment variables, or database columns are added.

## Source References

| Claim | Repository | Location | Commit |
|---|---|---|---|
| Quiet renewal steps and network rule | `pilotswarm` | `packages/app/web/src/auth/providers/entra.js:35-87` | `f46e801aa` |
| Page-load initialization | `pilotswarm` | `packages/app/web/src/auth/providers/entra.js:101-135` | `f46e801aa` |
| Sign-in notification and Sign-out path | `pilotswarm` | `packages/app/web/src/auth/providers/entra.js:141-178` | `f46e801aa` |
| Server admission and `notifySignIn` call | `pilotswarm` | `packages/app/web/src/auth/use-portal-auth.js:100-138` | `f46e801aa` |
| Deep-link URL reader and storage key | `pilotswarm` | `packages/app/web/src/lib/deep-link.js:12-70` | `f46e801aa` |
| Sign-in gate deep-link stash timing | `pilotswarm` | `packages/app/web/src/App.jsx:1117-1122` | `f46e801aa` |
| Existing sign-in unit tests | `pilotswarm` | `packages/app/web/test/portal-sign-in.test.mjs:387-452` | `f46e801aa` |
