# Privacy

Puku runs on your computer. This page says what stays there and what leaves it.

## On your computer

Your chats, bots, tasks, settings and project files stay in the Puku home folder (`~/.puku`) and in
your own project folders. We cannot read them.

When an agent works, your prompts and the code it reads go to the provider you chose, such as
OpenAI, Anthropic or Google, under that provider's own terms.

## Puku Connect

Puku Connect is optional. It lets your phone or another computer reach the computer that runs Puku.
If you create an account and link a computer, these services hold data for it:

- **Clerk** runs sign-in. It holds your email address, your sign-in method and your sessions.
- **The Puku relay** holds your account's id, the names and public keys of the computers you link,
  their connection addresses, the devices you register for notifications, the titles and status of
  chats that are running (for those notifications) and short technical logs.
- **Cloudflare** carries the connection between your devices and your computer.

The relay sets up the connection. It does not store your messages or your files. If you turn on
phone notifications, their short text passes through the relay and the phone's push service.

Unlinking a computer in **Settings → Sharing & access** removes its connection.

## Usage data

This edition of Puku sends no usage events, surveys or feedback. See
[Product usage data](./telemetry.md).

## Remove your data

- **On a computer**: uninstall Puku and delete the `~/.puku` folder.
- **On a phone**: uninstall the app.
- **Puku Connect**: unlink each computer in **Settings → Sharing & access** first, then ask us to
  delete the account.

## Questions

Open an [issue on GitHub](https://github.com/Mans230/puku/issues). Issues are public, so leave out
anything private.
