"""Report only destinations. Trace data can contain application payloads."""
import collections
import ipaddress
import re
import sys

destinations = collections.Counter()
with open(sys.argv[1], errors="replace") as trace:
    for line in trace:
        for value in re.findall(r'sin6?_addr=(?:inet_addr\("|inet_pton\(AF_INET6, ")([\da-f.:]+)"', line):
            destinations[ipaddress.ip_address(value)] += 1
if not any(address.is_loopback for address in destinations):
    raise SystemExit("No loopback traffic captured")
for address, count in destinations.items():
    print(address, count)
