# Security

## Reporting a vulnerability

Report a vulnerability privately, not in a public issue: on this repository's **Security** tab,
choose **Report a vulnerability**, or email security@cluvio.com.

Say what an attacker can do, and include the steps or code that show it. We reply where you reported it,
and publish an advisory with the fixed version once one is released.

## Supported versions

Fixes go into the latest release only. Upgrade to it to get them.

## What is in scope

This library runs in the browser of the person viewing an embedded dashboard. Reports about it are
in scope, for example:

- accepting a message from a window or origin other than the dashboard's iframe;
- posting a sharing secret or an action to an origin other than the dashboards host;
- a way for the embedding page's input to change which dashboard, link or secret is loaded.

Some things are by design, and not vulnerabilities in this library:

- **The viewer can read the sharing secret.** It is in the iframe's URL and in the messages the
  library sends, and its claims are readable without the Embed Secret. Limit what it allows when
  your server signs it: short expiry, `fixed_parameters`, `hidden_reports`.
- **The dashboard ID and sharing token are public.** On a link that requires a sharing secret,
  they open nothing without one.
- **The library never sees the Embed Secret.** Keeping that secret on your server, and checking
  what you sign into a sharing secret, is up to the embedding application.

A vulnerability in Cluvio itself, rather than in this library, can be reported the same way.
