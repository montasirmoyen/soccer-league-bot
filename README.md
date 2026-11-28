# soccer-league-bot

An efficient yet lightweight Discord bot to manage your virtual soccer leagues.

## What you'll need to deploy your own:
- A Discord account to create an application and a bot associated with it
    - https://discord.com/
    - https://discord.com/developers/applications
- A MongoDB account to create a cluster and connect a driver to it
    - https://www.mongodb.com/
- Connect to a Discord bot called "RoVer" for role bindings/management and to get their API
    - https://rover.link/
    - https://rover.link/guilds/[guild/server-id]/api
- An alternate account on Roblox to automate role control within groups, and the alternate account's cookie
    - https://www.roblox.com/home
    - [How to get the ALT's cookie?](https://devforum.roblox.com/t/about-the-roblosecurity-cookie/2305393)
- A bot hosting service
    - [Would recommend you to try Railway, great interface and performance at just $5/month](https://railway.com/)
    - Or just have a laptop running 24/7 in your basement lol

#### .env file format:
```
TOKEN=<discord-bot-token>
CLIENT_ID=<discord-app/client-id>
MONGODB_URI=<clusters-connection-uri>
ROBLOX_COOKIE=<alt-account-cookie>
ROVER_API_KEY=<rover-api-key>
SPREADSHEET_ID=<google-spreadsheet-id>
GOOGLE_CREDENTIALS=<service-account-json>
```

#### Google Sheets setup:
- Enable the Google Sheets API in the Google Cloud project used by the service account.
- Share the spreadsheet with the service account's `client_email`; grant Editor access because the bot updates player data.
- Set `SPREADSHEET_ID` to the ID in the spreadsheet URL.
- Set `GOOGLE_CREDENTIALS` to the service account key JSON. For a single-line `.env` value, encode newlines in `private_key` as `\n`.
- Budget-changing operations are serialized per team. If a MongoDB or Sheets step leaves synchronization uncertain, the team is marked `budgetSyncPending` and further budget-changing operations are blocked until staff reconciles the Playersheet team assignment and clears that flag.
