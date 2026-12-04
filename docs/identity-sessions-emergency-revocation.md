# Emergency: Revoke Your Sign-In at Entra

Revoke in PilotSwarm stops this cluster from using your token. It does not
contact Microsoft Entra. Use these steps when you need to stop your sign-in
everywhere, for example if you think a token was exposed.

## 1. Sign out everywhere

1. Open My Account: <https://myaccount.microsoft.com>.
2. Select **Sign out everywhere**.

This ends your refresh sessions on every device and app.

## 2. Do the same with PowerShell

```powershell
Connect-MgGraph -Scopes User.RevokeSessions.All
Revoke-MgUserSignInSession -UserId me
```

This calls the Microsoft Graph API `POST /users/{id}/revokeSignInSessions`.
You or your Entra admin run it. PilotSwarm never calls it for you.

- It ends your refresh tokens and sign-in sessions.
- It does not end access tokens that were already issued. See step 4.
- It signs you out of every app and device, not only PilotSwarm.
- It needs the extra Graph permission `User.RevokeSessions.All`.

## 3. Remove the app's consent

1. Open My Apps: <https://myapps.microsoft.com>.
2. Find the PilotSwarm portal app and remove its permissions.

The app then cannot get a new token for you until you consent again.

## 4. Know the limit

A token that was already issued stays valid until it expires, usually 60 to
90 minutes. The exception is a service that supports
Continuous Access Evaluation: it can reject the token earlier.

## 5. If your account is compromised

Contact your Entra admin. They can block sign-in, reset your credentials and
revoke your sessions for you.
