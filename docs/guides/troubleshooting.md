# Troubleshooting

Symptoms, their usual causes, and what to do. When something is not listed
here, run agent and client with a logger that prints `debug`
(`log: { ...console, debug: console.log }`): they log every message they
send and receive.

## A call times out

`Function call "<context>::<function>()" on agent "<agent>" timed out (> 12000 ms)`

From 3.20.0 the message goes on, after a colon, with what the client can
tell from the agents' announcements: that the agent is offline or unknown,
that the class lists no such static function (and which it lists), that the
function is a member function, that the class does not offer what was asked
of it (a `create`, a `delete` or a `callAll` its registration left out), or
that the agent lists no such instance.
Without such an ending the request was sent to an agent that should have
answered.

| Cause | Check |
| --- | --- |
| The instance does not exist | `client.getAvailableInstances({ className, agent })`. A request for an unknown instance reaches no agent and is never answered. |
| The function is static but called on an instance, or the other way round | the class info: `client.getAvailableStaticFunctions(...)`, `getAvailableMemberFunctions(...)`. |
| The agent is offline or under another name | `client.getAvailableAgents()`. |
| Agent and client are in different domains | both `domain` options. |
| The message was lost (QoS 0) on an unstable link | use `bestEffort: false` on both sides. |
| The function takes longer than the timeout | raise `timeout` on the client, or return a promise: a promise is answered when it settles, without a time limit. |

## The class of an agent is not found in time

`Connection to class "<class>" on agent "<agent>" and domain "<domain>" timed out (> 12000 ms)`

The client waits for the agent to announce the class before it sends a
call, a `create` or a `getInstance`, and gave up. From 3.20.0 the message
ends with what it waited for: `... : agent "a1" is online and offers no
class "Termostat" (it offers: Thermostat)`, or that no agent of that name
is known and which agents are online.

| Cause | Check |
| --- | --- |
| The agent is not running, or not yet | start the agent first; `client.getAvailableAgents()` lists the agents online. |
| The agent offers no class of that name | `client.getAvailableClasses({ agent })`, and the `VrpcAdapter.register` calls of the agent. |
| Agent and client are in different domains, or on different brokers | both `domain` and `broker` options. |
| The broker is slow - the public test broker at times is | raise `timeout` on the client, or run a broker of your own (see [Getting started](../getting-started.md#1-set-up-a-project)). |

## A call lost its answer

`Function call "<context>::<function>()" on agent "<agent>" lost its answer: <reason>`

The answer can no longer arrive, so the call failed at once instead of
waiting. Calling again is safe as far as VRPC goes; whether the function ran
is unknown.

| Reason | What happened |
| --- | --- |
| `this client lost its connection` | the client's broker connection dropped while it waited. With a clean session nothing published meanwhile reaches it. |
| `the agent went offline` | the agent's will arrived while a promise of it was pending. |
| `the agent connected anew` | the agent announced itself from a new connection - it restarted, or its connection was taken over - while a promise of it was pending. |
| `the client ended` | `client.end()` was called while the call waited. |

## `The arguments are passed as one object`

`TypeError: The arguments are passed as one object, create({ agent,
className, instance, args }): got the string "Thermostat"`

The client's functions take their arguments as one object, not one by one;
the message shows the call. Two functions name an instance first, by a
string: `getInstance(instance, { agent, className })` and
`delete(instance, { agent, className })`. And `args` is an array, also for
a single argument: `args: ['kitchen']`.

## `the option "<name>" is not known and has no effect`

A warning of an agent or a client, logged once: an option was given that
nobody reads, so the default took its place. The message names the option
that was probably meant - `brokerUrl` for `broker` - and all that exist. An
agent or client without a `broker` connects to the public test broker.

## `Could not find function: <name>`

The function is not published. Functions starting with `_`, functions an
object only gets at run time, `constructor`, and `emit` and Node's other
emitter internals never are. See
[What is published](expose-classes.md#what-is-published).

## `Could not find context: <name>`

The instance was deleted while the request was on its way, or the request
names an instance that never existed on a topic the agent listens to.

## `Instance '<name>' is isolated to another connection`

An isolated instance belongs to the connection that created it. Another
client, or the same program after a new `VrpcClient` was made, cannot use it.
Create a shared instance if several clients need it.

## An isolated instance is gone after a network hiccup

When a client's connection breaks, the broker publishes its will and the
agents delete its isolated instances - also when the client reconnects a
moment later. Create them again after a reconnect (`client.on('connect',
...)`), or use shared instances for state that must survive.

## A handler receives nothing

| Cause | Check |
| --- | --- |
| The function is not recognized as an event function, so the handler was sent as a one-shot callback | name it `on<Name>`, declare `@returns {Registration}` (and use `requiresSchema: true` on the client), or call it through `proxy.vrpcOn(...)`. See [Writing event functions](event-functions.md). |
| The subscription ended or was lost | listen to the client's `ended` and `lost` events. |
| The subscription was refused | the subscribing call rejected, and nothing is kept of it: the event function threw, a client older than 3.6 met an agent of 3.15, or one subscription id was reused with other arguments. Call it again once the cause is gone. |
| The class calls the handler before returning, to greet | that greets the first subscriber only: move it into `greet`. |

## A new subscriber does not get the current value

The class greets inside its event function, which reaches only the
subscribers present at that first call. Give its registration a `greet`
function ([Greeting](event-functions.md#greeting)).

## An event arrives twice

Two subscriptions: one callback subscribed to two functions, or to the same
function with two different arguments - for example a topic `#` and a topic
`line/+/state` that both match. `client.getSubscriptions({ callback })`
lists them.

Every event twice, from a client's first reconnect on: a client before
3.20.0 at a broker that delivers a message once for every matching
subscription (VerneMQ does). Update the client.

## An agent keeps restarting its connection

Two agents with the same name in the same domain take each other's session
over in turn. Give each agent its own name; the default name is the same for
every agent of one installation.

## A refused connection

`Connection refused: Not authorized`, repeated with a growing delay: the
broker refuses the credentials. Check `token` or `username` and `password`,
and the broker's permissions for the username (see
[Securing a deployment](security.md)). Agents and clients keep retrying, so
fixing the broker side is enough.

## Instances are missing after an agent restart

Instances live in memory. Use [persistence](persistence.md); a record that
cannot be restored is quarantined and listed by `persistor.status()`.
