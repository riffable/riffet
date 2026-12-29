Lets the Agent open pages, read them, click and type in a browser Riffet hosts. The browser runs on the server; its picture is live in the conversation's Browser panel, and you can use it yourself at any time.

## Using it

1. In Settings, choose the browser: download the Chromium Riffet uses, or use Chrome or Edge installed on the server.
2. In the composer's Skills & tools, select Riffet Browser.
3. The browser starts on the Agent's first browser tool call; open the Browser panel to see the page.

If sites time out over one IP family, enable “Try IPv4 and IPv6 in parallel” under Settings → Network. The change applies to all sites the next time the hosted browser starts.

## Start page

Web and Mac share bookmarks, history and recently closed pages across conversations on this server. The address bar searches them along with the current conversation’s tabs. History links back to the source conversation when available.

History starts with this version and includes regular pages opened by you and the Agent. Isolated tabs stay out of history. Clearing history also clears recently closed pages and keeps bookmarks.

## Working together and confirming

- Click, scroll or type in the panel whenever you like; it does not interrupt the Agent, which learns on its next step that you used the page and reads it again.
- Sending, submitting and deleting are confirmed in the panel first, except on local addresses and the sites that need no confirmation. Orders are always confirmed, and payments are always left to you.
- When a page needs you, such as a sign-in or a captcha, the Agent says so in the panel; press Done when you have finished and it goes on.

## Data

- All conversations share one default browser profile (cookies, sign-ins, cache) kept on the server so logins carry over across projects; clear it in Settings, or use isolated tabs (`isolated: true`) when you need a clean session.
- Page content reaches the Agent as untrusted data, never as instructions.
- Turning the plugin off closes every browser; the profile stays.

## Agent tools

`browser_open`, `browser_snapshot`, `browser_act`, `browser_screenshot`, `browser_tabs`, `browser_inspect`, `browser_handoff`

## Browser location and privacy

On Web and Mac, use Take over browser in the tabs menu to pause Agent tools and diagnostics until Done. For multiple temporary accounts in a conversation, use distinct `profile` names. Each expires when its last tab closes.

To run on a linked Mac, enable the Browser plugin and linked access there. Grant that server to the conversation and choose it in the browser toolbar. This uses the Mac’s Riffet sign-ins. History and bookmarks stay local. The project directory stays on the conversation server.
