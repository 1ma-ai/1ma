# Open files in your editor from a browser

When you open 1ma in a browser, 1ma can open files in the editors installed
on the computer that runs the browser. Settings → Files → **Local editor
integration** turns this on. It is optional.

## How it works

Every machine of a 1ma server runs a small 1ma helper. The helper finds the
installed editors and opens files in them. It listens only on its own
computer, never on the network, and it answers a 1ma page only at the server
address its machine was added with. The 1ma page in your browser talks to
the helper once you turn the integration on.

## Before you start

The computer with the browser has to be one of the server's machines. A
machine gives the server more than editor access: the server can run tasks
on it and read and change its files. Add a computer only if you trust the
server with it. If you only want to use 1ma in the browser, leave Local
editor integration off; everything else works without it.

## Turn it on

1. If the computer with the browser is not listed in Settings → Machines,
   choose **Add a machine** there and run the installer it gives you on that
   computer.
2. Open 1ma in that browser at the server address the machine was added with
   (the address in the installer command), with the same scheme, host and
   port, and go to Settings → Files.
3. Choose **Enable** under Local editor integration.
4. If the browser asks whether the page may connect to software on this
   computer or on your local network, allow it. 1ma asks for this only when
   you choose Enable, never on a normal page load.

The helper then opens that computer's files in its editors.

## If it does not connect

1. Check that the computer with the browser is listed and connected in
   Settings → Machines.
2. Check that the browser shows 1ma at the server address the machine was
   added with. The helper does not answer the same server at another address,
   for example its bb connect address when the machine was added through
   Tailscale.
3. Check that the browser allows local network access for the 1ma page. If
   Settings says the browser blocked it, allow it in the browser's site
   settings and reload 1ma.
4. Go back to Settings → Files and choose **Retry**.

Phones and tablets need no helper. Opening files in an editor is simply not
offered there.
