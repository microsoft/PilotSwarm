# Tool sandboxes

A tool sandbox is a separate container or virtual machine in which an agent runs its commands. The Worker talks to the model, and the sandbox does the work. This folder has all pages about it, in reading order.

| Page | Read it if you want to |
|---|---|
| [Brain and hands](./brain-and-hands.md) | Understand the idea, who trusts whom, and which walls a host must build |
| [Product spec](./product-spec.md) | Know what people get, and where sandboxes can run |
| [User guide](./user-guide.md) | Use a sandbox |
| [Architecture](./architecture.md) | Understand how it works, without the code, and [who can talk to whom](./architecture.md#who-can-talk-to-whom) |
| [Internals](./internals.md) | Change the code |
| [Provider guide](./provider-guide.md) | Connect a platform of your own, step by step |
| [Provider reference](./provider-reference.md) | Look up a call, a field or an error code |
| [AKS examples](./aks-examples.md) | Copy a complete example for Linux, Kata or Windows |
| [Operator guide](./operator-guide.md) | Switch sandboxes on, run them, and upgrade |
| [Tests](./tests.md) | Run the tests, and see which failure is tested where |

Two more pages belong to this topic. The [promises](../formal/tools-sandbox/promises.md) say what the formal models check. The [CMS schema](../architecture/internals/cms-schema.md#tool-sandboxes-migrations-0115-to-0125) describes the tables.
