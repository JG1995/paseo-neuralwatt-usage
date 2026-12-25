# Paseo Neuralwatt Usage

Paseo usage-source plugin for [Neuralwatt](https://neuralwatt.com). It adds your Neuralwatt account to Paseo's native Usage view, `paseo usage` and the sidebar meter.

## Requirements

- Paseo 0.22.4 or newer
- A Neuralwatt API key on the daemon host:
  - in `~/.pi/agent/auth.json` under `neuralwatt`, or
  - in `NEURALWATT_API_KEY`

A `baseUrl` override in `~/.pi/agent/extensions/neuralwatt.json` is respected when present.

## Install

From Git:

```bash
paseo plugin install git:JG1995/paseo-neuralwatt-usage
```

Or from a local checkout:

```bash
npm install
paseo plugin install /absolute/path/to/paseo-neuralwatt-usage
```

Plugins must be enabled on the daemon (`paseo daemon config set pluginsEnabled true`).

## What it shows

- **Credits used** and a **Credits** dollar balance from the prepaid credit pool
- **Daily free energy** with its reset time, when the account has it
- **Plan energy** for active subscriptions, with the billing period reset
- **Key allowance** when the API key has a spend allowance
- Current-month and lifetime spend, requests, tokens and energy

One window is marked as the sidebar summary (subscription energy, else key allowance, else credits, else daily free energy). Other windows and the balance can be pinned from the Usage view.

## Development

```bash
npm install
npm run typecheck
paseo plugin reload neuralwatt-usage-source
```

The account is read from `GET /v1/quota` and cached by Paseo for two minutes.
