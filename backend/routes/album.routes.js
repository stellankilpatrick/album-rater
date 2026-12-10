import express from "express";
import pool from "../db/database.js";
import { requireAuth } from "../auth/auth.middleware.js";
import {
  getAlbumDetailsPublic, createAlbum,
  getAllAlbumsPublic, updateAlbumTitle, updateAlbumArtist, updateAlbumCover,
  updateAlbumAdjustor,
  getUserRatedAlbums, updateAlbumRatingForUser, getAlbumDetailsPrivate,
  getUserAlbumScores, updateAlbumReleaseDate, deleteUserAlbumRating,
  getAlbumGenres, getAllGenres, addGenreToAlbum, removeGenreFromAlbum,
  getAlbumGenreRank, getAlbumYearRank, getAlbumDecadeRank, getAlbumArtistRank,
  getAlbumOverallRank, getAdjacentAlbums, updateAlbumReview, syncUserScore10s, updateAlbumType, updateAlbumOfficial
} from "../models/album.models.js";
import { addSongsToAlbum } from "../models/song.models.js";
import { findOrImportTypedAlbum } from "../models/spotify.models.js";
import { createNotification } from "../routes/notification.routes.js"


const router = express.Router();

router.param("username", async (req, res, next, username) => {
  try {
    const userRes = await pool.query(
      `SELECT id, username FROM users WHERE username = $1`,
      [username]
    );
    const user = userRes.rows[0];
    if (!user) return res.status(404).json({ error: "User not found" });

    req.profileUser = user;
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch user" });
  }
});

//////////////////////////////////////////////////////////////////////
/////
///// PUBLIC ROUTES
/////
//////////////////////////////////////////////////////////////////////

///// /albums

// ---------------------
// GET ALL ALBUMS
// ---------------------
router.get("/", async (req, res) => {
  try {
    const albums = await getAllAlbumsPublic();
    res.json(albums);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch albums" });
  }
});

// ---------------------
// GET ALBUM BY ID
// Show logged-in user's rating if available
// ---------------------
router.get("/:id", async (req, res) => {
  try {
    const album = await getAlbumDetailsPublic(req.params.id);
    if (!album) return res.status(404).json({ error: "Album not found" });

    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch album" });
  }
});

// ---------------------
// RATE ALBUM SONGS
// ---------------------
router.post("/:id/rate", requireAuth, async (req, res) => {
  try {
    const { ratings, bumpActivity = true, isDraft = false } = req.body;
    if (!Array.isArray(ratings)) return res.status(400).json({ error: "Invalid ratings" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      for (const r of ratings) {
        await client.query(
          `
          INSERT INTO song_ratings (user_id, song_id, rating, updated_at, activity_visible)
          VALUES ($1, $2, $3, NOW(), $4)
          ON CONFLICT (user_id, song_id)
          DO UPDATE SET
            rating = EXCLUDED.rating,
            updated_at = CASE WHEN $4 THEN NOW() ELSE song_ratings.updated_at END,
            activity_visible = CASE
              WHEN $5 THEN FALSE
              WHEN $4 THEN TRUE
              ELSE song_ratings.activity_visible
            END
          `,
          [req.user.id, r.songId, r.rating, Boolean(bumpActivity) && !isDraft, isDraft]
        );
      }

      // Keep album_ratings in sync (support drafts)
      await updateAlbumRatingForUser(req.user.id, Number(req.params.id), bumpActivity, isDraft);

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    await syncUserScore10s(req.user.id);

    const album = await getAlbumDetailsPublic(req.params.id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to rate album" });
  }
});

// ---------------------
// ADD SONG TO ALBUM
// ---------------------
router.post("/:id/songs", requireAuth, async (req, res) => {
  const { title, num, featured } = req.body;
  const id = req.params.id;

  if (!title || !num) return res.status(400).json({ error: "Missing title or track number" });

  const album = await addSongsToAlbum(id, [{ title, num, featured }]);
  res.json(album.songs[album.songs.length - 1]);
});

router.delete("/:id", requireAuth, async (req, res) => {
  try {
    const albumId = req.params.id;

    // Count ratings for the album
    const ratingRes = await pool.query(
      `
      SELECT COUNT(sr.song_id) AS "ratingCount"
      FROM songs s
      LEFT JOIN song_ratings sr ON sr.song_id = s.id
      WHERE s.album_id = $1
      `,
      [albumId]
    );

    if (parseInt(ratingRes.rows[0].ratingCount) > 0) {
      return res.status(400).json({
        error: "Album cannot be deleted once it has ratings"
      });
    }

    // Delete album (songs cascade)
    await pool.query(`DELETE FROM albums WHERE id = $1`, [albumId]);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete album" });
  }
});

router.patch("/:id/title", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { title } = req.body;

  if (!title || !title.trim()) {
    return res.status(400).json({ error: "Title cannot be empty" });
  }

  try {
    const success = updateAlbumTitle(id, title.trim());
    if (!success) return res.status(404).json({ error: "Album not found" });

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album title" });
  }
});

router.patch("/:id/artist", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { artist } = req.body;

  if (!artist || !artist.trim()) {
    return res.status(400).json({ error: "Artist name cannot be empty" });
  }

  try {
    const success = updateAlbumArtist(id, artist.trim());
    if (!success) return res.status(404).json({ error: "Album not found" });

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album artist" });
  }
});

router.patch("/:id/cover", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { cover } = req.body;

  if (!cover) return res.status(400).json({ error: "Cover image URL required" });

  try {
    const success = updateAlbumCover(id, cover.trim());
    if (!success) return res.status(404).json({ error: "Album not found" });

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album cover" });
  }
});

router.patch("/:id/release-date", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { releaseDate } = req.body;

  if (!releaseDate) return res.status(400).json({ error: "Release date cannot be empty" });

  try {
    const success = await updateAlbumReleaseDate(id, releaseDate.trim());

    if (!success) {
      return res.status(404).json({ error: "Album not found" });
    }

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album release date" });
  }
});

router.patch("/:id/type", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { type } = req.body;

  if (!type) return res.status(400).json({ error: "Album type required" });

  try {
    const success = await updateAlbumType(id, type.trim());
    if (!success) return res.status(404).json({ error: "Album not found" });

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album type" });
  }
});

router.patch("/:id/official", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { official } = req.body;

  if (official === undefined) return res.status(400).json({ error: "Official status required" });

  try {
    const success = await updateAlbumOfficial(id, official);
    if (!success) return res.status(404).json({ error: "Album not found" });

    const album = await getAlbumDetailsPublic(id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album official status" });
  }
});

// PATCH /albums/:id/adjustor - allow logged-in user to set their per-review adjustor
router.patch("/:id/adjustor", requireAuth, async (req, res) => {
  try {
    const albumId = Number(req.params.id);
    const userId = req.user.id;
    let parsed = Number(req.body.adjustor);
    if (!isFinite(parsed)) return res.status(400).json({ error: "Invalid adjustor" });

    // allow negative adjustors; clamp to reasonable bounds server-side if desired
    if (parsed > 10) parsed = 10;

    const updated = await updateAlbumAdjustor(userId, albumId, parsed);
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update adjustor" });
  }
});

// force non official projects to be non-official
router.patch("/:id/official", requireAuth, async (req, res) => {
  const { id } = req.params;
  const { official } = req.body;

  if (official === undefined) return res.status(400).json({ error: "Official status required" });

  try {
    const album = await pool.query("SELECT type FROM albums WHERE id = $1", [id]);
    if (album.rows.length === 0) return res.status(404).json({ error: "Album not found" });

    const allowedType = ["album", "ep"].includes(album.rows[0].type);
    if (official && !allowedType) {
      return res.status(400).json({ error: "Only albums and EPs can be marked as official" });
    }

    const success = await updateAlbumOfficial(id, official);
    const updated = await getAlbumDetailsPublic(id);
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update album official status" });
  }
});

// ---------------------
// CREATE OR FIND ALBUM
// Any user can create a rating version of an existing album
// ---------------------
router.post("/new", requireAuth, async (req, res) => {
  try {
    const { title, artist, releaseDate, songs = [], coverArt, rating, type, official } = req.body;
    if (!title || !artist) return res.status(400).json({ error: "Title and artist required" });

    // Already on the site or on Spotify: send the user to that album instead of creating a duplicate
    const matchingAlbumId = await findOrImportTypedAlbum(title, artist);
    if (matchingAlbumId) return res.json({ id: matchingAlbumId, existing: true });

    // Create album (make sure createAlbum is async and uses Postgres)
    const album = await createAlbum({ title, artist, releaseDate, songs, cover_art: coverArt, type: type || "album", official: official || false });

    // Insert initial ratings if provided
    if (rating !== undefined && album.songs.length > 0) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const song of album.songs) {
          await client.query(
            `INSERT INTO song_ratings (user_id, song_id, rating, created_at, updated_at)
            VALUES ($1, $2, $3, NOW(), NOW())
            ON CONFLICT (user_id, song_id)
            DO UPDATE SET rating = EXCLUDED.rating, updated_at = NOW()`,
            [req.user.id, song.id, rating]
          );
        }

        // Keep album_ratings in sync
        await updateAlbumRatingForUser(req.user.id, album.id, true, false);

        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }

    await syncUserScore10s(req.user.id);

    res.status(201).json(album); // return full album object
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create album" });
  }
});

// Get all available genres
router.get("/genres/all", async (req, res) => {
  try {
    const genres = await getAllGenres();
    res.json(genres);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch genres" });
  }
});

router.get("/:id/genres", requireAuth, async (req, res) => {
  try {
    const genres = await getAlbumGenres(req.params.id);
    res.json(genres);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch genres" });
  }
});

// Add genre to album
router.post("/:id/genres", requireAuth, async (req, res) => {
  const { name } = req.body;
  if (!name?.trim()) return res.status(400).json({ error: "Genre name required" });

  try {
    await addGenreToAlbum(req.params.id, name);
    const genres = await getAlbumGenres(req.params.id);
    res.json(genres);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to add genre" });
  }
});

// Remove genre from album
router.delete("/:id/genres/:genreId", requireAuth, async (req, res) => {
  try {
    await removeGenreFromAlbum(req.params.id, req.params.genreId);
    const genres = await getAlbumGenres(req.params.id);
    res.json(genres);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to remove genre" });
  }
});

//////////////////////////////////////////////////////////////////////
/////
///// PRIVATE ROUTES
/////
//////////////////////////////////////////////////////////////////////

// ===============================
// GET ALL ALBUMS USER HAS RATED
// ===============================
router.get("/users/:username", requireAuth, async (req, res) => {
  try {
    const userId = req.profileUser.id;
    const albums = await getUserRatedAlbums(userId);

    // Fetch score10 from database instead of recalculating
    const { rows: scores } = await pool.query(
      `SELECT album_id, score10, adjusted_rating FROM album_ratings WHERE user_id = $1 AND is_draft = FALSE`,
      [userId]
    );

    const scoreMap = new Map(scores.map(s => [s.album_id, s.adjusted_rating != null ? s.adjusted_rating : s.score10]));

    const enrichedAlbums = albums.map(album => ({
      ...album,
      // prefer persisted per-user adjusted_rating if present, otherwise fall back to stored score10
      score10: scoreMap.get(album.id) ?? 0
    }));

    res.json(enrichedAlbums);
  } catch (err) {
    console.error("Route error:", err);
    res.status(500).json({ error: "Failed to fetch albums" });
  }
});

// ===============================
// GET ALL DRAFT ALBUMS FOR USER
// ===============================
router.get("/drafts/users/:username", requireAuth, async (req, res) => {
  try {
    const userId = req.profileUser.id;
    const { rows } = await pool.query(
      `SELECT a.id, a.title, a.cover_art AS "coverArt",
        (SELECT STRING_AGG(ar.name, ' & ' ORDER BY ar.name) FROM album_artists aa JOIN artists ar ON ar.id = aa.artist_id WHERE aa.album_id = a.id) AS artist
       FROM album_ratings ar
       JOIN albums a ON a.id = ar.album_id
       WHERE ar.user_id = $1 AND ar.is_draft = TRUE
       ORDER BY ar.updated_at DESC`,
      [userId]
    );
    res.json(rows.map(r => ({ ...r, artist: r.artist || '' })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch drafts" });
  }
});

// ===============================
// GET ALBUM BY ID OF USER
// ===============================
router.get("/:id/users/:username", requireAuth, async (req, res) => {
  try {
    const albumId = Number(req.params.id);
    const userId = req.profileUser.id;

    const album = await getAlbumDetailsPrivate(albumId, userId);
    if (!album) return res.status(404).json({ error: "Album not found" });

    // Get stored score10 from database
    const { rows } = await pool.query(
      `SELECT score10 FROM album_ratings WHERE user_id = $1 AND album_id = $2`,
      [userId, albumId]
    );

    const { rows: pfpRows } = await pool.query(
      `SELECT pfp FROM users WHERE id = $1`,
      [userId]
    );

    album.songs = album.tracks.map(t => ({
      id: t.id,
      num: t.num,
      title: t.title,
      featured: t.featured,
      musicVideoUrl: t.musicVideoUrl,
      localRating: t.rating,
      comment: t.comment,
      isBest: t.isBest,
      isWorst: t.isWorst,
      review: t.review
    }));

    delete album.tracks;

    res.json({
      ...album,
      // send adjusted per-user rating to frontend as the `score10` field
      score10: (album.adjustedRating != null) ? Number(album.adjustedRating) : (rows[0]?.score10 ?? null),
      pfp: pfpRows[0]?.pfp ?? null
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch album" });
  }
});

// GET mutual friends for album recommendation
router.get("/:id/users/:username/mutuals", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.username FROM follows f1
       JOIN follows f2 ON f2.follower_id = f1.following_id AND f2.following_id = f1.follower_id
       JOIN users u ON u.id = f1.following_id
       WHERE f1.follower_id = $1`,
      [req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to get mutual friends" });
  }
});


// LIKE / DISLIKE AN ALBUM
router.get("/:albumId/users/:username/liked", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT liked FROM album_ratings WHERE album_id = $1 AND user_id = $2`,
      [req.params.albumId, req.profileUser.id]
    );
    res.json({ liked: rows[0]?.liked ?? null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch like status" });
  }
});

router.patch("/:albumId/users/:username/liked", requireAuth, async (req, res) => {
  try {
    const { liked } = req.body;
    if (![1, 0, -1].includes(liked)) {
      return res.status(400).json({ error: "liked must be 1 (Good), 0 (Mid), or -1 (Bad)" });
    }
    await pool.query(
      `UPDATE album_ratings SET liked = $1 WHERE album_id = $2 AND user_id = $3`,
      [liked, req.params.albumId, req.profileUser.id]
    );
    await syncUserScore10s(req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update like status" });
  }
});

router.patch("/:id/users/:username/song-tags", requireAuth, async (req, res) => {
  if (req.user.id !== req.profileUser.id) {
    return res.status(403).json({ error: "You can only edit your own song tags" });
  }

  const albumId = Number(req.params.id);
  const parseSongId = value => {
    if (value == null) return null;
    const songId = Number(value);
    return Number.isInteger(songId) && songId > 0 ? songId : NaN;
  };
  const bestSongId = parseSongId(req.body.bestSongId);
  const worstSongId = parseSongId(req.body.worstSongId);

  if (!Number.isInteger(albumId) || albumId <= 0 ||
      Number.isNaN(bestSongId) || Number.isNaN(worstSongId)) {
    return res.status(400).json({ error: "Album and song IDs must be positive integers" });
  }
  if (bestSongId !== null && bestSongId === worstSongId) {
    return res.status(400).json({ error: "A song cannot be both best and worst" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows: albumRows } = await client.query(
      `SELECT id FROM albums WHERE id = $1 FOR UPDATE`,
      [albumId]
    );
    if (!albumRows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Album not found" });
    }

    const selectedSongIds = [bestSongId, worstSongId].filter(id => id !== null);
    if (selectedSongIds.length > 0) {
      const { rows: songsInAlbum } = await client.query(
        `SELECT id FROM songs WHERE album_id = $1 AND id = ANY($2::int[])`,
        [albumId, selectedSongIds]
      );
      if (songsInAlbum.length !== selectedSongIds.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Tagged songs must belong to this album" });
      }
    }

    await client.query(
      `UPDATE song_ratings sr
       SET is_best = FALSE, is_worst = FALSE
       FROM songs s
       WHERE sr.song_id = s.id
         AND sr.user_id = $1
         AND s.album_id = $2`,
      [req.user.id, albumId]
    );

    if (bestSongId !== null) {
      await client.query(
        `INSERT INTO song_ratings (user_id, song_id, is_best, activity_visible)
         VALUES ($1, $2, TRUE, FALSE)
         ON CONFLICT (user_id, song_id)
         DO UPDATE SET is_best = TRUE, is_worst = FALSE`,
        [req.user.id, bestSongId]
      );
    }
    if (worstSongId !== null) {
      await client.query(
        `INSERT INTO song_ratings (user_id, song_id, is_worst, activity_visible)
         VALUES ($1, $2, TRUE, FALSE)
         ON CONFLICT (user_id, song_id)
         DO UPDATE SET is_best = FALSE, is_worst = TRUE`,
        [req.user.id, worstSongId]
      );
    }

    await client.query("COMMIT");
    res.json({ bestSongId, worstSongId });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err);
    res.status(500).json({ error: "Failed to save song tags" });
  } finally {
    client.release();
  }
});


// ---------------------
// RATE ALBUM SONGS
// ---------------------
router.post("/:id/rate/users/:username", requireAuth, async (req, res) => {
  try {
    if (req.user.username !== req.params.username) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { ratings, bumpActivity = true, isDraft = false } = req.body;
    if (!Array.isArray(ratings)) return res.status(400).json({ error: "Invalid ratings" });
    const publishActivity = Boolean(bumpActivity) && !isDraft;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // insert/update song ratings
      for (const r of ratings) {
        await client.query(
          `INSERT INTO song_ratings (user_id, song_id, rating, updated_at, activity_visible)
          VALUES ($1, $2, $3, NOW(), $4)
          ON CONFLICT (user_id, song_id)
          DO UPDATE SET
            rating = EXCLUDED.rating,
            updated_at = CASE WHEN $4 THEN NOW() ELSE song_ratings.updated_at END,
            activity_visible = CASE
              WHEN $5 THEN FALSE
              WHEN $4 THEN TRUE
              ELSE song_ratings.activity_visible
            END`,
          [req.user.id, r.songId, r.rating, publishActivity, isDraft]
        );
      }

      // update album_ratings table (pass bumpActivity so silent saves don't bump timestamps)
      await updateAlbumRatingForUser(req.user.id, Number(req.params.id), bumpActivity, isDraft);

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    await syncUserScore10s(req.user.id);

    if (publishActivity) {
      // notify anyone who recommended this album to this user
      const { rows: recRows } = await pool.query(
        `SELECT r.from_user_id, a.title
          FROM recommendations r
          JOIN albums a ON a.id = r.album_id
          WHERE r.to_user_id = $1 AND r.album_id = $2`,
        [req.user.id, Number(req.params.id)]
      );
      for (const rec of recRows) {
        await createNotification(pool, {
          userId: rec.from_user_id,
          type: "recommendation_rated",
          fromUserId: req.user.id,
          albumId: Number(req.params.id),
          message: `${req.user.username} rated ${rec.title}, which you recommended to them`
        });
      }
    }

    const album = await getAlbumDetailsPublic(req.params.id);
    res.json(album);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to rate album" });
  }
});

// ---------------------
// GET ALBUM READY TO RATE
// ---------------------
router.post("/:id/users/:username", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const album = await getAlbumDetailsPublic(id);
    if (!album) return res.status(404).json({ error: "Album not found" });

    const userRatingsRes = await pool.query(
      `SELECT sr.song_id, sr.rating
      FROM song_ratings sr
      JOIN songs s ON s.id = sr.song_id
      WHERE sr.user_id = $1 AND s.album_id = $2`,
      [req.user.id, album.id]
    );

    res.json({
      ...album,
      userRatings: userRatingsRes.rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch album for rating" });
  }
});

// delete album rating
router.delete("/:id/users/:username", requireAuth, async (req, res) => {
  try {
    if (req.user.username !== req.params.username) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const userId = req.user.id;
    const { id } = req.params;

    await deleteUserAlbumRating(userId, id);
    await syncUserScore10s(userId);

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete album ratings" });
  }
});

router.get("/:albumId/following-reviews", requireAuth, async (req, res) => {
  try {
    const reviewsRes = await pool.query(
      `SELECT u.id, u.username, u.pfp, ar.rating, ar.score10, ar.is_draft AS "isDraft"
        FROM follows f
        JOIN album_ratings ar ON ar.user_id = f.following_id AND ar.is_draft = FALSE
        JOIN users u ON u.id = ar.user_id
        WHERE f.follower_id = $1 AND ar.album_id = $2`,
      [req.user.id, req.params.albumId]
    );

    res.json(reviewsRes.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to get following reviews" });
  }
});

router.get("/:id/rank/genre/:genre/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAlbumGenreRank(req.params.id, req.params.genre, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch genre rank" });
  }
});

router.get("/:id/rank/year/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAlbumYearRank(req.params.id, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch year rank" });
  }
});

router.get("/:id/rank/decade/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAlbumDecadeRank(req.params.id, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch decade rank" });
  }
});

router.get("/:id/rank/artist/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAlbumArtistRank(req.params.id, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch artist rank" });
  }
});

router.get("/:id/rank/overall/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAlbumOverallRank(req.params.id, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch overall rank" });
  }
});

router.get("/:id/rank/adjacent/users/:username", requireAuth, async (req, res) => {
  try {
    const result = await getAdjacentAlbums(req.params.id, req.profileUser.id);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch adjacent albums" });
  }
});

// album review
router.patch("/:id/review/users/:username", requireAuth, async (req, res) => {
  try {
    if (req.user.username !== req.params.username) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const { review, bumpActivity = true, isDraft = false } = req.body;
    const result = await updateAlbumReview(req.user.id, req.params.id, review, bumpActivity, isDraft);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update review" });
  }
});

// tracked/untracked
router.patch("/:albumId/users/:username/untracked", requireAuth, async (req, res) => {
  const { untracked } = req.body;
  try {
    await pool.query(
      `UPDATE album_ratings SET untracked = $1 WHERE album_id = $2 AND user_id = $3`,
      [untracked, req.params.albumId, req.user.id]
    );
    res.json({ success: true, untracked });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update untracked status" });
  }
});

router.get("/users/:username/genres", requireAuth, async (req, res) => {
  try {
    const userId = req.profileUser.id;
    const { rows } = await pool.query(`
      SELECT DISTINCT g.id, g.name
      FROM genres g
      JOIN album_genres ag ON ag.genre_id = g.id
      JOIN albums a ON a.id = ag.album_id
      JOIN songs s ON s.album_id = a.id
      JOIN song_ratings sr ON sr.song_id = s.id
      WHERE sr.user_id = $1
      ORDER BY g.name
    `, [userId]);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch genres" });
  }
});

// ALBUM REVIEW COMMENTS
router.get("/:albumId/users/:username/comments", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.content, c.created_at, c.parent_id, u.username,
              COUNT(l.id) AS like_count,
              BOOL_OR(l.user_id = $3) AS liked_by_me
       FROM album_review_comments c
       JOIN users u ON u.id = c.user_id
       LEFT JOIN likes l ON l.target_type = 'review_comment' AND l.target_id = c.id
       WHERE c.album_id = $1 AND c.reviewed_user_id = $2
       GROUP BY c.id, u.username
       ORDER BY c.created_at ASC`,
      [req.params.albumId, req.profileUser.id, req.user.id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to get comments" });
  }
});

router.post("/:albumId/users/:username/comments", requireAuth, async (req, res) => {
  const { content, parentId } = req.body;
  if (!content?.trim()) return res.status(400).json({ error: "Comment cannot be empty" });
  try {
    const { rows } = await pool.query(
      `INSERT INTO album_review_comments (user_id, album_id, reviewed_user_id, content, parent_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, content, created_at, parent_id`,
      [req.user.id, req.params.albumId, req.profileUser.id, content.trim(), parentId ?? null]
    );

    const { rows: albumRows } = await pool.query(`SELECT title FROM albums WHERE id = $1`, [req.params.albumId]);

    if (req.user.id !== req.profileUser.id) {
      await createNotification(pool, {
        userId: req.profileUser.id,
        type: "comment",
        fromUserId: req.user.id,
        albumId: Number(req.params.albumId),
        message: `${req.user.username} commented on your review of ${albumRows[0].title}`
      });
    }

    if (parentId) {
      const { rows: parentRows } = await pool.query(
        `SELECT user_id FROM album_review_comments WHERE id = $1`,
        [parentId]
      );
      const parentAuthorId = parentRows[0]?.user_id;
      if (parentAuthorId && parentAuthorId !== req.user.id) {
        await createNotification(pool, {
          userId: parentAuthorId,
          type: "reply",
          fromUserId: req.user.id,
          albumId: Number(req.params.albumId),
          targetUsername: req.profileUser.username,
          message: `${req.user.username} replied to your comment on ${albumRows[0].title}`
        });
      }
    }

    res.json({ ...rows[0], username: req.user.username, like_count: 0, liked_by_me: false });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to post comment" });
  }
});

router.delete("/:albumId/users/:username/comments/:commentId", requireAuth, async (req, res) => {
  try {
    // allow commenter or review owner to delete
    await pool.query(
      `DELETE FROM album_review_comments
       WHERE id = $1 AND (user_id = $2 OR reviewed_user_id = $2)`,
      [req.params.commentId, req.user.id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete comment" });
  }
});

export default router;