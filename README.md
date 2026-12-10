# AI Chat browser code (Datagram)

Everything the signed-in [AI Chat](https://datagram.net/chat) page runs in your browser, exactly as datagram.net serves it.
The end-to-end encryption of synced chats is in [`src/public/js/chat-sync.js`](src/public/js/chat-sync.js): your chats are
encrypted in the browser (AES-256-GCM, keys unlocked by your passkey or recovery code) before anything reaches our servers.

## Check it
- [extension/](extension/) is the Datagram Code Verify browser extension, which does these checks for you on every visit
  (it reads [fingerprints.json](fingerprints.json): the last 10 releases, with SHA-256 and SRI per file).
- [FINGERPRINTS.txt](FINGERPRINTS.txt) lists the SHA-256 of every file. Each release is tagged `code-<release>`, where
  <release> is the first 8 characters of `shasum -a 256 FINGERPRINTS.txt`; AI Chat shows it at the bottom of the chat list.
- Live fingerprints: https://datagram.net/chat/verify
- `curl -s https://datagram.net/public/js/chat-sync.js | shasum -a 256` and compare.
- The chat page carries Subresource Integrity hashes, so browsers refuse a changed file.

## What this does not show
What our servers do. For that you rely on our policy (prompts and answers are never stored) and our own hardware.

`marked.min.js` and `purify.min.js` are unchanged copies of the open-source [marked](https://github.com/markedjs/marked) and
[DOMPurify](https://github.com/cure53/DOMPurify) packages. Everything else © Datagram; published for review.
Security reports: https://datagram.net/contact
