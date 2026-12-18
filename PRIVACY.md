# DaemonBot Privacy Policy

**Effective date:** October 29, 2026

This Privacy Policy explains what information DaemonBot (the "Bot") and its web control panel (the "Panel"), together the "Service", collect, how that information is used and shared, how long it is kept, and the choices available to you. The Service is operated by **SmileDaemon** ("we", "us").

## 1. Who this policy covers

- **Members:** anyone in a Discord server ("Server") where the Bot has been added, whether or not they use its commands.
- **Panel users:** anyone who signs in to the Panel with Discord.

The Service works within Discord, which handles your account under its own [Privacy Policy](https://discord.com/privacy). This policy covers only what the Service itself does.

## 2. Information we collect

### 2.1 Moderation and server records

- **Server events:** changes such as members joining or leaving, role and nickname updates, moderation actions, and updates to channels, roles, invites and server settings. Records include the member's Discord user ID, username and avatar.
- **Messages:** the Bot reads messages to apply the word filter but does not store them, except in ticket transcripts (below). If a message is edited or deleted, its text is recorded in the Server's log.
- **Invites:** which invite a member used to join, and who created it.
- **Warnings and tickets:** warnings and their reasons, and the details and status of support tickets. When a ticket closes, a transcript of its conversation is saved, including message text, authors, times and attachment links.
- **Security:** if a Server's administrators turn on raid protection, the Bot may remove messages, time out or remove members, or restrict permissions to stop spam and raids. It keeps a record of recent raids, including which members joined during them, and checks new members' account age during a raid.
- **Backups:** copies of a Server's channels, roles and permission settings, so they can be restored. Messages are not included.

### 2.2 Usage statistics

Unless a Server's administrators ask us to turn them off (Section 7), the Service keeps usage statistics for the Server's members:

- **Messages:** message and reaction counts, and the channels they were posted in. Message text is not kept.
- **Voice:** time spent in voice channels.
- **Games:** games shown in a member's Discord activity status, and time spent in them. Each Server keeps its own record of this.
- **Interactions:** counts of replies, mentions and reactions between members, and time spent together in voice or games.
- **Server totals:** totals such as messages, active members, joins and leaves.

**Opting out:** members can opt out of these statistics in a Server by emailing smiledaemon77@gmail.com with the Server's name or ID and their Discord username or user ID. Statistics already kept about the member in that Server are deleted, and no more are kept there. Server totals are not affected.

### 2.3 Levels

Unless a Server's administrators turn them off, members earn experience points (XP) in each Server for sending messages and for time spent in voice with other members. The Service keeps each member's XP total and when they last earned XP from a message. Message text is not kept. Administrators can adjust a member's XP, and XP is kept while levels are turned off.

Opting out of usage statistics in a Server (Section 2.2) also deletes the member's XP there and stops them earning XP in that Server.

**Levels from other bots:** a Server's administrators can import members' levels from another bot's leaderboard export in the Panel. The file passes through the Panel's server, which deletes it as soon as the Bot has read it, and the Bot holds it only while the import is previewed (up to 30 minutes). Members who have opted out are skipped. To allow the latest import to be undone, the Service keeps each member's XP from before and after it.

If a Server turns it on, members can also bring their level over from MEE6, Tatsu or Amari once, with /claim-level. To look it up, the Service sends that bot's service the Server's ID and, for Tatsu and Amari, the member's user ID, and keeps only that member's result: which bot it came from, when, and the XP and level found.

Each import, undo and claim is recorded in the Server's log.

### 2.4 Panel users

When you sign in to the Panel, Discord shares your user ID, username, avatar and Server list, which we use only to determine which Servers you can manage. To keep this current, the Service also keeps the user IDs of each Server's owner and of members who can manage it, which are not shown in the Panel, and checks your permissions in Discord before applying a change. We also keep a secure sign-in record and a record of changes you make through the Panel. If you accept the Terms and this policy for a Server, we record that you did and when.

### 2.5 Before a Server accepts the Terms

The Bot starts working in a Server as soon as it is added, before an administrator accepts the Terms and this policy. From then on it keeps the usage statistics in Section 2.2 and the levels in Section 2.3, records the server events, edited and deleted messages and invites in Section 2.1, and applies the word filter.

Until the Terms are accepted, the Bot's commands and the Panel's settings for that Server are locked (for Servers that added the Bot before November 3, 2026, once 14 days have passed since they were asked to accept), so nothing else can be set up or turned on, and the Panel shows administrators only the Terms and this policy. Once the Terms are accepted, administrators can see what was collected from the time the Bot joined. If the Terms are declined, the Bot leaves the Server. Information already collected is not deleted, but can be deleted on request (Section 7).

### 2.6 What we do not collect

We do not collect your email address, password, payment details, IP address (beyond what our hosting providers log automatically, see Section 5), direct messages, or messages in channels the Bot cannot see.

## 3. How we use information

- **Moderation and server management:** filtering messages, logging events for administrators, handling tickets and keeping warning records.
- **Community insights:** helping a Server's administrators understand how their Server is used. They can view the usage statistics described in Section 2.2.
- **Operating the Service:** fixing problems, preventing abuse and understanding which features are used.

We do not sell personal information, use it for advertising, or share it with data brokers.

## 4. Who can see it

- **Server administrators:** members with Manage Server or Administrator can see the information in Sections 2.1 and 2.2 for their own Server only, through the Panel and the Server's log channel. They cannot see anything recorded in other Servers, including a member's game or voice time there.
- **The operator:** we can see the information for every Server the Bot is in.
- **Moderators and staff:** anyone who can read a Server's log channel can see the entries posted there. Staff who handle tickets can see open ones. Closed tickets, and transcripts of other members' tickets, are open only to the Server's administrators and the role it chooses for its ticket archive. Members can read and export transcripts of their own tickets.
- **Other members:** everyone in a Server can see members' levels and rank in that Server.

## 5. Service providers

The Service relies on these providers, each of which processes data under its own terms:

| Provider | Role | What it handles |
|---|---|---|
| Discord Inc. | Platform and sign-in | Everything the Bot receives |
| Cloudflare, Inc. | Hosts the Panel's server and database | Log entries, Server statistics, Server snapshots, Panel sessions and level import files |
| GitHub, Inc. | Hosts the Panel's website | Standard web request logs |
| Oracle Corporation | Runs the Bot | Everything in Section 2 |

These providers may store and process data in the United States and in other countries.

When a member brings their level over from another bot (Section 2.3), the request goes to that bot's service (MEE6, Tatsu or Amari), which handles it under its own terms.

## 6. How long we keep it

| Information | Kept for |
|---|---|
| Log entries in the Panel's database, including deleted and edited message text | 90 days |
| Server statistics | Daily for 90 days, then as weekly and monthly totals until the Bot leaves the Server |
| Daily message counts | 30 days |
| Usage statistics | Until deleted on request, or until the Server's administrators delete them |
| Levels and XP, including levels brought over from other bots | Until the Server's administrators reset them, or until the member opts out |
| Level import files | On the Panel's server until the Bot reads them (at most 30 days), then up to 30 minutes while the import is previewed |
| XP before and after the latest level import | Until the next import or an undo, or until the member opts out |
| Warnings and tickets | Until deleted by the Server's administrators or on request |
| Ticket transcripts | Up to 30 days |
| Raid records | The 20 most recent raids |
| Server backups | The 10 most recent backups |
| Entries posted in a Server's log channel | Until that Server's moderators delete them (they are ordinary Discord messages) |
| Panel sign-ins | 7 days |
| Record of changes made through the Panel | 30 days |
| Each Server's latest snapshot | Replaced on every update, and deleted when the Bot leaves the Server |

**Earlier copy of the Panel's data:** in December 2026 the Panel moved to a new hosting account with the same provider. We can no longer access the previous account, so the copy of the Panel's data held there is no longer used or updated, no new sign-ins to it are possible, and we cannot currently change or delete it, including on request. Its own daily cleanup still removes log entries after 90 days and expired sign-ins for as long as it runs.

## 7. Your choices and rights

- **Server administrators** can have usage statistics turned off for their Server the same way members opt out: by emailing smiledaemon77@gmail.com with the Server's name or ID. Collection of that information then stops for the Server.
- **Members** can opt out of usage statistics and levels in a Server by emailing smiledaemon77@gmail.com and naming that Server, as described in Section 2.2. They can also hide game activity by turning off Discord's *Share your activity status* setting. They can stop all collection in a Server by leaving it. Leaving does not delete information already collected. To have it deleted, contact us.
- **Access, correction and deletion:** you can ask us for a copy of the information we hold about you, or ask us to correct or delete it, by contacting us (Section 11). We will respond within 30 days. We may need to confirm that you control the Discord account in question.
- **Objection:** depending on where you live, you may have the right to object to processing based on legitimate interests (Section 8), or to complain to your local data protection authority.

## 8. Legal bases (EEA, UK and similar laws)

We process this information on the basis of legitimate interests: ours, and those of each Server's administrators, in moderating, securing, running and understanding their communities. For Panel users, we process sign-in information to provide the Panel you asked to use.

## 9. Children

Discord requires its users to be at least 13 years old, or older where local law requires. The Service is not directed at children under that age, and we do not knowingly collect their information. If you believe we hold such information, contact us and we will delete it.

## 10. Security and changes

Data is sent only over encrypted connections. The Panel is open only to signed-in administrators of each Server, and to the operator. No system is perfectly secure.

We may update this policy. If we make significant changes, we will update the effective date and announce them in the Bot's support server or through the Panel before they take effect.

## 11. Contact

**SmileDaemon**, smiledaemon77@gmail.com
