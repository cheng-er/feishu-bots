# M5b G6 compatibility fixture

`m5b-g6-bc29dea-notices.json` is the unmodified `notices.json` emitted by the notice manager from commit `bc29dea` during an isolated run. The application, account, group and text are fictional. The old manager received a simulated rate-limit response; its retry update logged `INTERNAL`, so the captured persisted item is in `sending` state. The file is used to verify conservative recovery of an ambiguous in-flight send, not as evidence of a live Feishu delivery or of a successful retry.
