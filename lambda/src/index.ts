import { ScheduledHandler } from 'aws-lambda'
import { Axios } from 'axios'
import * as AWS from 'aws-sdk'
import { mapper } from './ddb'
import { Song } from './model/song'
import { Secrets } from './secrets'
var SpotifyWebApi = require('spotify-web-api-node')

async function updateSirius403Count(count: number): Promise<void> {
    const functionName = process.env.AWS_LAMBDA_FUNCTION_NAME;
    if (!functionName) return;
    try {
        const lambdaClient = new AWS.Lambda();
        const config = await lambdaClient.getFunctionConfiguration({ FunctionName: functionName }).promise();
        const env = config.Environment?.Variables ?? {};
        await lambdaClient.updateFunctionConfiguration({
            FunctionName: functionName,
            Environment: { Variables: { ...env, SIRIUS_403_COUNT: String(count) } },
        }).promise();
        console.info(`SIRIUS_403_COUNT updated to ${count}`);
    } catch (err) {
        console.error('Failed to update SIRIUS_403_COUNT:', err);
    }
}

async function notifyTokenAlert(subject: string, message: string): Promise<void> {
    const topicArn = process.env.SNS_TOPIC_ARN;
    if (!topicArn) return;
    try {
        const sns = new AWS.SNS();
        await sns.publish({ TopicArn: topicArn, Subject: subject, Message: message }).promise();
        console.info(`SNS alert sent: ${subject}`);
    } catch (err) {
        console.error('Failed to send SNS alert:', err);
    }
}

export const handler: ScheduledHandler = async () => {

    var spotifyApi = new SpotifyWebApi({
        clientId: Secrets.SPOTIFY_CLIENT_ID,
        clientSecret: Secrets.SPOTIFY_API_KEY,
        redirectUri: 'https://google.com/',
    });

    // Likely unnecessary, remove later
    await spotifyApi.clientCredentialsGrant().then(
        function(data: { body: { [x: string]: any } }) {
          spotifyApi.setAccessToken(data.body['access_token']);
        },
        function(err: any) {
          console.log('Something went wrong when retrieving an access token', err);
          throw new Error(err);
        }
      );

    let access_token = new Song();
    access_token.artist = "access_token";
    access_token.title = "access_token";

    let refresh_token = new Song();
    refresh_token.artist = "refresh_token";
    refresh_token.title = "refresh_token";

    refresh_token = await mapper.get(refresh_token);

    // Only used if the refresh_token is no longer authorized
    // Requires manually getting a code and putting it in DDB, use link in secrets.ts
    if (refresh_token.album === "empty") {
        access_token = await mapper.get(access_token);
        await spotifyApi.authorizationCodeGrant(access_token.album).then(
            function(data: { body: { [x: string]: any } }) {
                spotifyApi.setAccessToken(data.body['access_token']);
                access_token.album = data.body['access_token'];
                spotifyApi.setRefreshToken(data.body['refresh_token']);
                refresh_token.album = data.body['refresh_token'];
            },
            function(err: string | undefined) {
                console.error(err);
                throw new Error(err);
            }
        );
        await mapper.put(access_token);
        await mapper.put(refresh_token);
    } else {
        spotifyApi.setRefreshToken(refresh_token.album);
    }

    await spotifyApi.refreshAccessToken().then(
        async function(data: { body: { [x: string]: any } }) {
            spotifyApi.setAccessToken(data.body['access_token']);
            const newRefreshToken = data.body['refresh_token'];
            if (newRefreshToken && newRefreshToken !== refresh_token.album) {
                refresh_token.album = newRefreshToken;
                refresh_token.updatedAt = new Date().toISOString();
                spotifyApi.setRefreshToken(newRefreshToken);
                await mapper.put(refresh_token);
                console.info("Spotify refresh token rotated — updated in DDB");
            }

            if (refresh_token.updatedAt) {
                const msPerMonth = 1000 * 60 * 60 * 24 * 30.44;
                const monthsOld = (Date.now() - new Date(refresh_token.updatedAt).getTime()) / msPerMonth;
                if (monthsOld > 5) {
                    const remaining = (6 - monthsOld).toFixed(1);
                    console.warn(`Spotify refresh token is ${monthsOld.toFixed(1)} months old — expiry in ~${remaining} months`);
                    const warningRecord = new Song();
                    warningRecord.artist = 'token_alert';
                    warningRecord.title = 'expiring_soon';
                    let lastWarningAt: string | undefined;
                    try {
                        const savedWarning = await mapper.get(warningRecord);
                        lastWarningAt = savedWarning.updatedAt;
                    } catch (err: any) {
                        if (err?.name !== 'ItemNotFoundException') throw err;
                    }

                    const oneDayMs = 24 * 60 * 60 * 1000;
                    const warningIsRecent = lastWarningAt &&
                        Date.now() - new Date(lastWarningAt).getTime() < oneDayMs;
                    if (!warningIsRecent) {
                        await notifyTokenAlert(
                            'Spotify Refresh Token Expiring Soon',
                            `The Spotify refresh token for RadioscraperNew was last rotated ${monthsOld.toFixed(1)} months ago.\n\nIt may expire in approximately ${remaining} month(s). Please re-authorize the app to issue a fresh token.`
                        );
                        warningRecord.updatedAt = new Date().toISOString();
                        await mapper.put(warningRecord);
                    } else {
                        console.info('Skipping Spotify token expiry warning; one was sent within the last 24 hours');
                    }
                }
            }
        },
        async function(err: any) {
            const statusCode: number | undefined = err?.statusCode;
            console.error(`Spotify refreshAccessToken failed (${statusCode ?? 'unknown'}):`, err);
            // Only alert on client-side failures (4xx) — 5xx and network errors are transient
            if (statusCode && statusCode < 500) {
                await notifyTokenAlert(
                    'Spotify Refresh Token Expired',
                    `The Spotify refresh token for RadioscraperNew has expired or been revoked. The Lambda will stop adding songs until the token is renewed.\n\nStatus: ${statusCode}\nError: ${JSON.stringify(err?.body ?? err)}`
                );
            }
            throw new Error(String(err));
        }
    )

    let axios = new Axios({});

    let resp = await axios.get("https://www.siriusxm.com/servlet/Satellite?d=&pagename=SXM%2FServices%2FMountainWrapper&desktop=yes&channels=altnation");
    console.info("siriusXM status code " + resp.status);
    if (resp.status !== 200) {
        console.warn(`SiriusXM returned ${resp.status} — skipping this run`);
        if (resp.status === 403) {
            const currentCount = parseInt(process.env.SIRIUS_403_COUNT ?? '0', 10);
            await updateSirius403Count(currentCount + 1);
        }
        return;
    }

    const sirius403Count = parseInt(process.env.SIRIUS_403_COUNT ?? '0', 10);
    if (sirius403Count > 0) {
        await updateSirius403Count(0);
    }

    let response = JSON.parse(resp.data.toString());
    if (response?.channels?.altnation?.content?.type && 
        response.channels.altnation.content.type === "Song") {
        let song = new Song();
        song.artist = response.channels.altnation.content.artists[0].name;
        song.title = response.channels.altnation.content.title;
        song.album = response.channels.altnation.content.album.title;

        const titleLower = song.title.toLowerCase();
        const albumLower = (song.album ?? '').toLowerCase();
        if (titleLower.includes('remaster')) {
            console.info("Skipping remaster title: " + song.title);
            return;
        }
        if (albumLower.includes('remaster') || albumLower.includes('anniversary')) {
            console.info(`Skipping remaster/anniversary album: ${song.album} — ${song.artist} - ${song.title}`);
            return;
        }

        await mapper.get(song).then((alreadyExists: Song) => {
            console.info("Song already in DDB: " + JSON.stringify(alreadyExists));
        }).catch(async error => {
            if (error.name != "ItemNotFoundException") {
                console.error(error);
                throw error;
            }
            // Retrieve and add to spotify before writing to DDB
            console.info("Searching Song: " + song.toSearchString());

            await spotifyApi.searchTracks(song.toSearchString()).then(async function (response : Object) {
                // Dumb little thing to allow for untyped Object
                let responseString = JSON.stringify(response);
                let responseObject = JSON.parse(responseString);
                if(responseObject.statusCode != 200) {
                    console.error("Status Code: " + responseObject.statusCode);
                    throw new Error(responseObject);
                }
                console.info("Spotify Data: " + JSON.stringify(responseObject.body));
                let data = responseObject.body;
                if (data.tracks.items.length > 0) {
                    var index = 0;
                    if (data.tracks.items.length > 1) {
                        let track0 = data.tracks.items[0];
                        let track1 = data.tracks.items[1];
                        if (!track0.explicit && track1.explicit &&
                            track0.name === track1.name &&
                            JSON.stringify(track0.artists) === JSON.stringify(track1.artists)) {
                                index = 1;
                        }
                    }
                    const selectedTrack = data.tracks.items[index];
                    const releaseYear = parseInt(selectedTrack?.album?.release_date?.substring(0, 4), 10);
                    const currentYear = new Date().getFullYear();
                    const tooOld = !isNaN(releaseYear) && (currentYear - releaseYear) > 4;
                    if (tooOld) {
                        console.info(`Skipping song from ${releaseYear} (more than 4 years old): ${song.artist} - ${song.title}`);
                    } else {
                        console.info("Attempting to add song to playlist. Song URI: " + selectedTrack.uri);
                        await spotifyApi.addTracksToPlaylist(Secrets.SPOTIFY_PLAYLIST_ID, [selectedTrack.uri]).then(
                            async function (response: any) {
                                console.info("Successfully added to Playlist");
                                await mapper.put(song);
                            },
                            function (reason: string | undefined) {
                                console.error("Spotify addTracksToPlaylist failed.");
                                console.error(reason);
                                throw new Error(reason);
                            }
                        );
                    }
                } else {
                    console.error("Spotify searchTracks no results.");
                    console.error(JSON.stringify(data));
                    throw new Error("Spotify searchTracks no results. Query: " + song.toSearchString());
                }
            },
            function (err: string | undefined) {
                console.error("Spotify searchTracks error.");
                console.error(err);
                throw new Error(err);
            })
        })
    } else {
        if (response?.channels?.altnation?.content?.artists && 
            response.channels.altnation.content.artists[0].name === "alt nation") {
            // No song
            console.info("Non song response");
        } else {
            console.warn("Non song or invalid response: " + resp.data.toString());
            throw new Error("Not a song or an invalid response.");
        }
    }
}
