# Design notes

How the harder parts work, and why they were built that way. These are for people who change the compiler. To use Ichor,
read [`docs/`](../docs/README.md).

| Note | Question it answers |
|---|---|
| [replay-tasks.md](replay-tasks.md) | How can a program with tasks be replayed exactly, whatever the timing was? |
| [step-back.md](step-back.md) | How can `ichor replay --step` go backward through a crash without saving any state? |

Both are built. Each note starts with the design as planned, and ends with what came out.
