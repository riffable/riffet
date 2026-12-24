Talk to Riffet conversations from Feishu or Lark. Message the bot in a private chat or a group; Riffet starts or continues a conversation in the project chosen for that chat and writes thinking, tool calls and the answer back to a card. Approvals and questions can be answered in Feishu, and a conversation started there stays in sync with the other clients.

## Before you start

- The server must be able to connect out to Feishu or Lark. No public address is needed.
- Create the bot by scanning a code with the Feishu or Lark app. Riffet receives the App ID and App Secret and binds the person who scanned. You can also enter the App ID and App Secret of an existing app.
- Only one Riffet instance can connect per app. A second connection makes Feishu split events between them and messages go missing.

## Configuration

- Settings › Bots lists the bots, their connection state and a checklist of what is still missing: app activation, permissions (with a link to request them) and the first message received.
- By default, only bound Feishu accounts can use a bot. Bind with the one-time code shown in settings (valid 5 minutes), sent as `/bind <code>` to the bot in a private chat. A bot created by scanning binds the person who scanned automatically.
- Chat commands: `/new`, `/stop`, `/project`, `/status` and `/bind <code>`. Other messages starting with `/` go to the conversation as they are.

## Groups and conversations

- Group messages show who wrote them. The bot tags the sender on failure or when asking a question. Successful replies mention the sender in the footer by default. Turn this off in the bot’s card settings. The Agent can tag up to five people in the body of a reply using the participants identified in your message or the conversation history. If it tags you there, the footer skips the duplicate.
- By default, @ the bot in every group message, including replies in a topic. Private chats and their topics need no @.
- With **@ to start a topic**, messages in a topic already bound to the bot can omit the @ when they mention no one else. Replies without an @ require permission to read all group messages.
- Each topic has its own conversation by default. The **One session per chat** setting makes the whole group share one conversation.
- Each chat is bound to one project, chosen the first time you use it and changed with `/project`. Projects are not created from Feishu.
- Turns started in other clients are shown in the same topic and marked as coming from another client.

## Data

The App Secret is stored on the server in a private file and is never sent to clients; settings only show whether it is set. Images and files you send are downloaded by the server and attached to the conversation (up to 20 per message, 24 MB each). Project files an answer shows as an image or links to are uploaded to Feishu: images appear in the answer, and PDFs, documents, archives, audio and video follow it as separate messages. Files outside the project are not sent.

With the plugin off, bots disconnect. They and their chats are kept and reconnect when the plugin is turned on again.
