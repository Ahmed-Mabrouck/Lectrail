/**
 * @file The offscreen page's part in Gemini Notebook uploads: it makes a section's PDF when the
 * service worker asks (section-file.js).
 */
import * as db from '../library/db.js';
import { readPicture } from './pictures.js';
import { answerSectionFiles } from './section-file.js';

answerSectionFiles(picture => readPicture(db, picture));
