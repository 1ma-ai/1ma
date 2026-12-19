# Open files in your editor from a browser

When you open 1ma in a browser, 1ma can open files in the editors installed
on the computer that runs the browser. Settings → Files → **Local editor
integration** turns this on. It is optional.

## How it works

Every machine of a 1ma server runs a small 1ma helper. The helper finds the
installed editors and opens files in them. It listens only on its own
computer, never on the network, and it answers only the 1ma server the machine
belongs to. The 1ma page in your browser talks to the helper once you turn the
integration on.

## Turn it on

1. Make the computer with the browser one of the server's machines: in 1ma,
   open Settings → Machines, choose **Add a machine** and run the installer it
   gives you on that computer. Skip this if the computer is already listed
   there.
2. Open 1ma in that browser and go to Settings → Files.
3. Choose **Enable** under Local editor integration.
4. If the browser asks whether the page may connect to software on this
   computer or on your local network, allow it. 1ma asks for this only when
   you choose Enable, never on a normal page load.

The helper then opens that computer's files in its editors.

## If it does not connect

1. Check that the computer with the browser is listed and connected in
   Settings → Machines.
2. Check that the browser allows local network access for the 1ma page. If
   Settings says the browser blocked it, allow it in the browser's site
   settings and reload 1ma.
3. Go back to Settings → Files and choose **Retry**.

Phones and tablets need no helper. Opening files in an editor is simply not
offered there.
