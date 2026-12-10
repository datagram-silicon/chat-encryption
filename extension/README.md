# Datagram Code Verify

A browser extension that checks the code [AI Chat](https://datagram.net/chat) runs in your browser against the code
Datagram publishes at [github.com/datagram-silicon/chat-encryption](https://github.com/datagram-silicon/chat-encryption).

On datagram.net/chat it checks, every time the page loads:
- every script on the page is in the published list, and the page told your browser the published fingerprint
  (Subresource Integrity), so your browser itself refused anything else;
- no inline scripts or inline event handlers;
- the page's security policy allows only those scripts (`script-src 'self'`, nothing unsafe);
- the offline helper `/chat/sw.js` matches its published SHA-256.

Green ✓ = matches. Red ! = doesn't: don't type anything sensitive, reload, and tell us. Grey ? = couldn't check.

**Privacy:** it reads only script tags and the security policy header of datagram.net/chat, downloads
`fingerprints.json` from GitHub and `/chat/sw.js` from datagram.net, and sends nothing anywhere. No analytics.

The fingerprint list comes from GitHub, not from our web server, so a compromised web server can't fake it,
and the repository's public history shows every release.
