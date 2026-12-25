Neuralwatt Usage adds a Neuralwatt account to Paseo's native Usage view, the `paseo usage` command and the sidebar meter.

It reads the Neuralwatt API key that the Pi provider uses, from `~/.pi/agent/auth.json` or `NEURALWATT_API_KEY`, and asks `https://api.neuralwatt.com/v1/quota` for the account balance. The API base URL follows a `baseUrl` override in `~/.pi/agent/extensions/neuralwatt.json` when one is set.

The report shows the credit balance in US dollars, the share of purchased credits consumed, the daily free energy allowance with its reset time, and, when the account has them, the subscription energy quota and the per-key spend allowance. One quota window is marked as the summary so it appears in the sidebar footer by default; the other windows and the credit balance can be pinned from the Usage view. Requests are read-only and refresh at most every two minutes.

No configuration is required beyond a Neuralwatt credential on the daemon host. The plugin reads local files and environment variables only to locate that credential, and sends it only to the Neuralwatt API.
