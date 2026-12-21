# Frugalkey: trust and verification

This repository is the part of Frugalkey that holds your API key and talks to AI providers. It is public so that anyone can check what happens to their key and compare the published background script with this code.

The rest of Frugalkey (the side panel UI and the website) lives in a private repository. The panel accepts the key during setup and sends it to the background process. The background process verifies and stores the key, makes provider requests and returns a masked label. The verifier covers background.js only.

## What to check

| Claim | Where to look |
|---|---|
| Keys are encrypted on your device with AES-GCM under a non-extractable key | `src/platform/vault.ts` |
| A key is sent only to the provider its prefix belongs to; an ambiguous `sk-` key is tried against OpenAI only | `src/core/detect.ts`, `addKey` in `src/background.ts` |
| Each provider's API host is fixed in code, and there is no Frugalkey server in the path | `src/adapters/` |
| Provider connections use the listed API hosts. xAI and OpenRouter require optional host access. ExtensionPay checks the plan | `data/providers.json` (`hostPermission`), `manifests/`, `scripts/build.mjs` |
| License checks send only ExtensionPay's own random install ID: never your API key, prompts, replies or usage figures | `refreshLicense` in `src/background.ts`; the [ExtPay library](https://github.com/Glench/ExtPay) in `node_modules/extpay` |
| The trial and Free-plan rules are the ones described on frugalkey.com | `src/core/plan.ts` |
| No cookies, sessions or chat websites are touched | Permissions are `storage` and `sidePanel` only (Firefox adds host access for extensionpay.com), with no content scripts |
| The meter shows caching savings (measured from provider-reported tokens) separately from trimming and splitting savings (estimated), and never counts output as a saving | `src/core/savings.ts` |
| Upgrade messages: at most one a day, never while a reply streams, a dismissal holds for 7 days, and paid users see none. Chat never stops because of the plan | `src/core/conversion.ts` |
| Usage totals are off unless you turn them on. They hold counts and rounded dollar totals only (no key, prompt, reply, page content or install ID), and nothing is sent while `USAGE_ENDPOINT` is `null` | `src/core/usage.ts`, `maybeReport` in `src/background.ts` |
| The uninstall page is a plain address with nothing about you added to it | `setUninstallURL` in `src/background.ts` |
| Step plan sends one request per step, each with an output limit that keeps the step within your budget at list price, and stops instead of sending when a step can't fit. It never loops on its own | `src/core/steps.ts`, `stepNext` in `src/background.ts` |
| Full history kept for Bring back full history stays on your device, is size-limited and is erased by Clear keys, chats and usage | `src/core/history.ts` |
| The founder license check asks ExtensionPay which plans are on sale and sends nothing about you | `refreshOffers` in `src/background.ts`, `src/core/offers.ts` |
| Half price (0.6.0) asks the same provider for its flex tier, or Claude's Message Batches API. If the cheaper tier is busy or unavailable, nothing is resent at full price until you tap to do so | `chat`, `sendLater` and `checkBatch` in `src/background.ts`, `src/core/tiers.ts` |
| Exact token counts (0.6.0) send Anthropic's free counting endpoint your instructions and only history it has already received in a message, summary or half-price request. A chat you transfer to Claude is not counted until you send it something (since 0.6.1; 0.6.0 counted it on transfer). Your unsent draft is never sent for counting | `countHistory` in `src/background.ts`, `sharedWith` in `src/core/transfer.ts`, `countRequest` in `src/adapters/anthropic.ts` |
| Short answers (0.6.0) adds one brevity rule to the system prompt and lowers the reply-length cap; nothing else changes | `prepare` in `src/background.ts`, `SHORT_RULE` in `src/core/rules.ts` |

## Conversation transfer

Check `src/core/transfer.ts` and `src/background.ts`. The Manual default asks before moving text. Auto carries conversation text every time the user switches provider. Separate uses individual provider histories. Switching operates locally. The next send or split sends the working conversation to the selected service, which can include sensitive text or a brief. OpenRouter also routes requests to an upstream model provider.

## Verify a store build

Download the package from the store (or use the zip attached to a GitHub release), then run:

```
npm ci
npm test
npm run verify -- path/to/frugalkey-chrome.zip
```

`verify` rebuilds `background.js` from this source and compares its SHA-256 hash with the file inside the package. A match verifies the background script only. Inspect the store manifest, UI and other files separately.

Frugalkey is not affiliated with Anthropic, OpenAI or Google.

## License

Source-available under the [PolyForm Shield License 1.0.0](LICENSE.md): you may read, run, modify and share this code for any purpose except building a product that competes with Frugalkey. It is public so it can be checked, not so it can be cloned into a rival product.
