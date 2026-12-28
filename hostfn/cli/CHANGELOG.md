# Changelog

## 0.4.0

- HostFn confirms that it is talking to your server before it signs in or sends anything. This covers every command that connects to a server, and the file sync.
  - **At the terminal**, HostFn shows a new server's name, port, kind of key and fingerprint and asks once whether it is yours. It remembers a yes in `~/.hostfn/known_hosts`. It does not ask about servers that are already in your own `~/.ssh/known_hosts`, and it never writes to that file.
  - **If a server's identity changes**, HostFn stops, shows both fingerprints and tells you how to remove the old entry if the change is yours.
- **Action needed for automatic deploys:** set `HOSTFN_KNOWN_HOSTS` to the identity of your server. Without it, a run with `--ci`, with the `CI` environment variable or without a terminal stops before anything is sent. To get the value, run `hostfn server identity <user@host>` at your terminal, compare the fingerprint, and store the line it prints. `--local` deploys do not need it.
- OpenSSH's `ssh-keygen` is required on machines that use HostFn to connect to a server.
- New command `hostfn server identity <host>` checks a server's identity without signing in and prints the value for `HOSTFN_KNOWN_HOSTS`.
- A deploy to several servers checks all of them before it sends anything to the first. A server that it cannot reach then is checked and reported at its own step.
- The file sync uses the port from `user@host:port`, and server addresses can be IPv6: `user@[2001:db8::1]:2222`.
- For every server, file sync connects directly over SSH and uses the host key checked by HostFn, so settings such as `ProxyJump`, `ProxyCommand` and `KnownHostsCommand` in your SSH config do not apply to the copy step.
- `hostfn server setup` refuses a `--port` that is not a whole number between 1 and 65535.
