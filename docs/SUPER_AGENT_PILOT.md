# Super Agent text pilot

This optional mode lets one paired device create a task and receive a Claude text answer in the original topic. Ordinary sessions and relay v6 keep their existing settings. The pilot cannot edit files, invoke tools, launch other agents, merge a change or retry a paid call. Use it only on a trusted single-owner machine.

Keep `TRINE_SUPER_TEAM` and `TRINE_SUPER_SUBSCRIPTIONS` unset. The [subscription integration](SUPER_AGENT_SUBSCRIPTIONS.md) requires separate provisioning.

## Prepare the machine

Use matching Web and agent builds. Pair the owner first. Choose a new private directory outside the agent home and its backups. Its owner must be the agent user and its mode must be 0700. Use canonical absolute paths. The operator file must be new. Existing prototype databases cannot be converted by this command.

Run these commands from the source root with Bun. Set the variables to the operator database path, existing agent home, paired device ID and a supported Claude model ID respectively. Use a pinned model version where possible. The model appears on the paired device.

```sh
operator=apps/agent/src/super-agent/operator.ts
bun "$operator" init "$PILOT_FILE" "$AGENT_HOME" "$DEVICE_ID" "$MODEL_ID"
```

Set `TRINE_SUPER_PILOT` to that same file path **only for the intended agent** at its next normal start. The variable is unset by default. An invalid file disables the optional feature. The initial start creates a separate v16 task store and epoch marker. Open machine settings on the registered device and enable Super Agent. Other paired devices may see the machine capability but cannot open this workspace. Re-pairing changes the binding. Keep the prior data offline for review if replacing a device.

## Approve one task

Create a topic, select the text project and create a task. Recording a message alone does not request an answer. In a separate trusted terminal, provide a dedicated Anthropic API key through `TRINE_PILOT_API_KEY` only to the approval process. Keep the key out of the agent environment, project files, shared dotenv files, shell history and logs. No ordinary session credentials are used.

```sh
bun "$operator" approve "$PILOT_FILE"
```

Review the exact serialized user message, including the goal, constraints, selected references and any included history. Treat its contents as untrusted. Type `SEND` within two minutes to transmit it over HTTPS to the [Anthropic Messages API](https://platform.claude.com/docs/en/api/messages/create). Other input denies the request. The agent checks its connection, device binding and witness before releasing approval. A response appears in the topic after refresh.

Each task permits one request, with at most 16,384 bytes of serialized input and a requested output limit of 1,024 tokens. One turn can be outstanding at a time. **There is no dollar cap.** The provider can bill a cancelled, truncated or failed request. Disconnecting the browser alone does not guarantee cancellation. The operator waits up to 45 seconds for the provider. The task deadline is three minutes. Consult provider billing for actual cost.

## Recover or stop

```sh
bun "$operator" list "$PILOT_FILE"
bun "$operator" resolve "$PILOT_FILE" "$TURN_ID"
```

The first command lists the last 20 turn IDs, prompt hashes, expiry times, states and available token counts. A `sending` turn may still be in flight. An interrupted send becomes `unknown` on cancellation or next agent startup and blocks further sends. Check that the old operator has exited and reconcile provider activity before using the second command on that specific ID. Type `REVIEWED` to record reconciliation. This never resubmits the request. A completed provider response may be lost before the topic updates. Check the topic and ledger before creating any new task.

Disable the feature in Web to stop dispatch. Omit the agent variable on subsequent starts to remove the entry point. Preserve the task store, epoch and operator file. These stores contain plaintext, including transient prompts and answers. Protect backups accordingly. Keep the operator file independent of agent and relay restores. A stale or missing witness requires offline reconciliation. Never initialize a replacement to bypass a hold. A coordinated rollback of all three stores cannot be detected. The pilot relies on local human review and does not guarantee complete delivery of relay input.
