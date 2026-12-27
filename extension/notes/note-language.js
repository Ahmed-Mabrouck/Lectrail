/**
 * @file A saved note's own words in the note's language: the headings, notices and sentences
 * Lectrail writes around the AI's text in the vault note, the section's Gemini Notebook source, the
 * flashcard deck, _Course.md and the course exports. They follow the Note language setting with its
 * subject and course overrides (knowledge.js effectiveSettings), never the interface's language
 * (i18n.js): the same notes give the same file whatever Chrome speaks.
 *
 * - noteLanguage('Arabic (Egypt)') is the language a typed Note language means, 'ar', or 'en' for
 *   one Lectrail has no words for.
 * - noteTexts('Arabic') is that language's words (the tables below).
 * - mainLanguage([…]) is the language of a document about several lectures.
 *
 * Never here, because code, links or Dataview queries depend on them: the frontmatter, file and
 * folder names, the lectrail:personal markers, ids, and Spaced Repetition's own syntax.
 *
 * Every uploaded section is compared by its English words (notebook-source.js sectionSources),
 * whatever language it is in. Any change to an English word below would therefore mark every
 * section already in Gemini Notebook as changed, and Google can't replace a source.
 *
 * Everything is pure and the same everywhere it runs: names and words come from these tables, and
 * only the plural rules from the browser. Numbers are Western digits in every language
 * (docs/BRAND.md).
 */

/** The codes of the languages that have a table of words. */
export const NOTE_LANGUAGES = Object.freeze(['en', 'ar', 'fr', 'es', 'de', 'pt']);

/**
 * Text for matching language names: letters without their accents, hamzas or vowel marks, lower
 * case, words apart by one space.
 *
 * @param {unknown} text The text.
 * @returns {string} The folded text.
 */
const fold = text =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** Each language's names as people type them: in English, in itself and in Arabic. */
const NAMES = new Map(
  Object.entries({
    en: 'english الإنجليزية الإنكليزية إنجليزي إنجليزية',
    ar: 'arabic العربية عربي عربية بالعربية',
    fr: 'french français française الفرنسية فرنسي فرنسية',
    es: 'spanish español española castellano الإسبانية إسباني إسبانية',
    de: 'german deutsch الألمانية ألماني ألمانية',
    pt: 'portuguese português portuguesa البرتغالية برتغالي برتغالية'
  }).flatMap(([code, names]) => names.split(' ').map(name => [fold(name), code]))
);
/**
 * The language a typed Note language means: its code ("ar", "ar-EG"), else the first language named
 * in it ("Arabic (Egypt)", "Brazilian Portuguese", "Arabic, keep English terms"), else English.
 *
 * @param {string} [text] The Note language setting.
 * @returns {'en'|'ar'|'fr'|'es'|'de'|'pt'} The code.
 */
export function noteLanguage(text) {
  const code = /^\s*([a-z]{2})(?:[-_][a-z\d_-]+)?\s*(?:\(.*)?$/i.exec(String(text ?? ''))?.[1];
  if (code && NOTE_LANGUAGES.includes(code.toLowerCase())) return code.toLowerCase();
  for (const word of fold(text).split(' ')) if (NAMES.has(word)) return NAMES.get(word);
  return 'en';
}

/**
 * A counted noun in one language, with {n} the count. A form a language has but the table leaves
 * out (French, Spanish and Portuguese "many", from a million up) reads as `other`.
 *
 * @param {string} language The code, for its plural rules.
 * @param {Record<string, string>} forms The text of each plural category.
 * @returns {(n: number) => string} The text for a count.
 */
const counted = (language, forms) => {
  const rules = new Intl.PluralRules(language);
  return n => (forms[rules.select(n)] ?? forms.other).replaceAll('{n}', n);
};

// English only: a saved note's words, as TEXTS below. The counted nouns its sentences use in more
// than one place, or inside a longer sentence.
const COUNT = {
  en: {
    lectures: counted('en', { one: '{n} lecture', other: '{n} lectures' }),
    sections: counted('en', { one: '{n} section', other: '{n} sections' })
  },
  ar: {
    // After "of": the genitive ("محاضرتين").
    lecturesOf: counted('ar', {
      zero: '{n} محاضرة',
      one: 'محاضرة واحدة',
      two: 'محاضرتين',
      few: '{n} محاضرات',
      many: '{n} محاضرة',
      other: '{n} محاضرة'
    }),
    sections: counted('ar', {
      zero: '{n} قسم',
      one: 'قسم واحد',
      two: 'قسمان',
      few: '{n} أقسام',
      many: '{n} قسمًا',
      other: '{n} قسم'
    })
  },
  fr: {
    lecturesNoted: counted('fr', { one: '{n} leçon avec notes', other: '{n} leçons avec notes' }),
    sections: counted('fr', { one: '{n} section', other: '{n} sections' })
  },
  es: {
    lectures: counted('es', { one: '{n} clase', other: '{n} clases' }),
    sections: counted('es', { one: '{n} sección', other: '{n} secciones' })
  },
  de: {
    lectures: counted('de', { one: '{n} Lektion', other: '{n} Lektionen' }),
    sections: counted('de', { one: '{n} Abschnitt', other: '{n} Abschnitte' })
  },
  pt: {
    lectures: counted('pt', { one: '{n} aula', other: '{n} aulas' }),
    sections: counted('pt', { one: '{n} seção', other: '{n} seções' })
  }
};

// English only: these are a saved note's words, chosen by its Note language, so the interface's t()
// has no part in them. Every language has every word (tests/unit/note-language.test.js).
const TEXTS = Object.freeze({
  en: {
    code: 'en',
    dir: 'ltr',
    // What goes between a label and its text, and between the items of a list.
    colon: ':',
    comma: ', ',
    // Names of sources that aren't a site's own name (core.js PLATFORM_NAMES has those).
    platforms: {},
    headings: {
      summary: 'Summary',
      ideas: 'Key ideas',
      code: 'Code',
      screenshots: 'My screenshots',
      terms: 'Key terms',
      questions: 'Review questions',
      doubts: 'Needs verification',
      related: 'Related',
      own: 'My notes'
    },
    // The summary of a lecture without AI notes.
    noNotes: 'Personal notes. No AI study notes have been generated.',
    // A moment of a document: a page or a passage.
    page: n => `Page ${n}`,
    passage: n => `Passage ${n}`,
    image: 'Image',
    imageAt: at => `Image at ${at}`,
    embedded: 'Embedded',
    myScreenshot: 'My screenshot',
    mySnip: 'My snip',
    screenOnly: 'From the screen only; no narration.',
    edited: 'Edited by the learner; source references retained.',
    evidence: 'Evidence',
    versions: n => `final of ${n} versions`,
    source: {
      intro:
        'Study notes on one section of an online course, written by Lectrail for Gemini Notebook.',
      course: 'Course',
      platform: 'Platform',
      category: 'Category',
      learningPath: 'Learning path',
      section: 'Section',
      part: 'Part',
      lectures: 'Lectures',
      inTitle: n => `(part ${n})`,
      split: n => `${n}; the section is too long for one source, so it is split between lectures`,
      draft: '(draft)',
      ownWords: "The learner's own words, not from the lecture.",
      legend:
        "Times in square brackets, like [7:40], are moments in that lecture's video. Images are described in words in square brackets.",
      legendOwn: 'Text under "My notes" is the learner\'s own, not the lecture\'s.',
      legendDraft: 'A lecture marked (draft) may still get more notes.'
    },
    deck: {
      title: '(flashcards)',
      intro:
        "Flashcards written by Lectrail from the key terms and review questions of this section, for the Obsidian Spaced Repetition plugin. Lectrail rewrites this file when the notes change and keeps each card's review schedule.",
      lecture: 'Lecture'
    },
    index: {
      progress: 'Progress',
      noted: (noted, known) => `${noted} of ${COUNT.en.lectures(known)} noted`,
      drafts: n => `, ${n} still draft`,
      none: 'No lectures listed yet',
      more: n => `${n} more not listed yet`,
      unlisted: n => `${COUNT.en.lectures(n)} not listed yet`,
      status: { draft: 'draft', final: 'final' },
      // A section's Gemini Notebook state, by the word the upload ledger gives (uploads.js
      // notebookStates), and how many sections are in it.
      states: {
        queued: 'queued',
        uploading: 'uploading',
        processing: 'processing',
        active: 'active',
        failed: 'failed',
        'changed since upload': 'changed since upload'
      },
      inState: (n, state) => `${COUNT.en.sections(n)} ${state}`,
      footer:
        'Lectrail rewrites this page each time it saves a lecture of this course: edit the lecture notes, not this page.'
    },
    export: {
      intro:
        'Course knowledge base assembled from saved lesson sessions. Coverage is partial; missing lessons and unobserved segments are not included.',
      compared: 'Compared with supplied outline; evidence coverage is still partial.',
      unverified: 'No verified course outline. Full-course completeness cannot be assessed.',
      missing: 'Missing lessons',
      lesson: n => `Lesson ${n}`,
      source: 'Source',
      session: 'Session',
      visual: 'Visual at',
      captions: 'Caption evidence',
      gaps: 'Capture gaps',
      tagline: 'Mark the moment. Keep the note.',
      partial:
        'Partial coverage: only saved lesson sessions and captured or imported caption evidence. Missing content is not included.',
      noneMissing:
        'No missing entries found in the supplied outline; this does not certify content coverage.',
      open: 'Open lesson'
    }
  },
  // docs/BRAND.md "Arabic" has the voice and the terms.
  ar: {
    code: 'ar',
    dir: 'rtl',
    colon: ':',
    comma: '، ',
    platforms: { local: 'مصدر محلي', web: 'الويب' },
    headings: {
      summary: 'الملخص',
      ideas: 'الأفكار الرئيسية',
      code: 'الشيفرة',
      screenshots: 'لقطاتي',
      terms: 'المصطلحات الأساسية',
      questions: 'أسئلة المراجعة',
      doubts: 'نقاط تحتاج إلى تحقّق',
      related: 'ذات صلة',
      own: 'ملاحظاتي'
    },
    noNotes: 'ملاحظات شخصية. لم يكتب الذكاء الاصطناعي ملاحظات دراسية.',
    page: n => `الصفحة ${n}`,
    passage: n => `المقطع ${n}`,
    image: 'صورة',
    imageAt: at => `صورة عند ${at}`,
    embedded: 'محتوى مضمّن',
    myScreenshot: 'لقطتي',
    mySnip: 'قصاصتي',
    screenOnly: 'من الشاشة فقط، دون شرح صوتي.',
    edited: 'حرّره المتعلم، مع الإبقاء على مراجع المصدر.',
    evidence: 'الأدلة',
    versions: counted('ar', {
      zero: 'النسخة الأخيرة من {n} نسخة',
      one: 'النسخة الأخيرة من نسخة واحدة',
      two: 'النسخة الأخيرة من نسختين',
      few: 'النسخة الأخيرة من {n} نسخ',
      many: 'النسخة الأخيرة من {n} نسخة',
      other: 'النسخة الأخيرة من {n} نسخة'
    }),
    source: {
      intro:
        'ملاحظات دراسية عن قسم واحد من دورة عبر الإنترنت، كتبها Lectrail لاستخدامها في Gemini Notebook.',
      course: 'الدورة',
      platform: 'المنصة',
      category: 'الفئة',
      learningPath: 'مسار التعلم',
      section: 'القسم',
      part: 'الجزء',
      lectures: 'المحاضرات',
      inTitle: n => `(الجزء ${n})`,
      split: n => `${n}؛ القسم أطول من أن يتسع له مصدر واحد، لذلك وُزّعت محاضراته على أكثر من جزء`,
      draft: '(مسودة)',
      ownWords: 'كلمات المتعلم نفسه، وليست من المحاضرة.',
      legend:
        'الأوقات بين قوسين مربعين، مثل [7:40]، هي لحظات في فيديو المحاضرة نفسها. والصور موصوفة بالكلمات بين قوسين مربعين.',
      legendOwn: 'النص تحت «ملاحظاتي» للمتعلم نفسه، وليس من المحاضرة.',
      legendDraft: 'المحاضرة التي بجانبها (مسودة) قد تضاف إليها ملاحظات أخرى.'
    },
    deck: {
      title: '(بطاقات مراجعة)',
      intro:
        'بطاقات مراجعة كتبها Lectrail من المصطلحات الأساسية وأسئلة المراجعة في هذا القسم، لإضافة Spaced Repetition في Obsidian. يعيد Lectrail كتابة هذا الملف كلما تغيرت الملاحظات، ويحتفظ بمواعيد مراجعة كل بطاقة.',
      lecture: 'المحاضرة'
    },
    index: {
      progress: 'التقدم',
      noted: (noted, known) => `${noted} من أصل ${COUNT.ar.lecturesOf(known)} لها ملاحظات`,
      drafts: counted('ar', {
        zero: '، منها {n} مسودة',
        one: '، منها مسودة واحدة',
        two: '، منها مسودتان',
        few: '، منها {n} مسودات',
        many: '، منها {n} مسودة',
        other: '، منها {n} مسودة'
      }),
      none: 'لم تُدرج محاضرات بعد',
      more: counted('ar', {
        zero: '{n} محاضرة أخرى لم تُدرج بعد',
        one: 'محاضرة أخرى لم تُدرج بعد',
        two: 'محاضرتان أخريان لم تُدرجا بعد',
        few: '{n} محاضرات أخرى لم تُدرج بعد',
        many: '{n} محاضرة أخرى لم تُدرج بعد',
        other: '{n} محاضرة أخرى لم تُدرج بعد'
      }),
      unlisted: counted('ar', {
        zero: '{n} محاضرة لم تُدرج بعد',
        one: 'محاضرة واحدة لم تُدرج بعد',
        two: 'محاضرتان لم تُدرجا بعد',
        few: '{n} محاضرات لم تُدرج بعد',
        many: '{n} محاضرة لم تُدرج بعد',
        other: '{n} محاضرة لم تُدرج بعد'
      }),
      status: { draft: 'مسودة', final: 'نهائي' },
      states: {
        queued: 'في الانتظار',
        uploading: 'قيد الرفع',
        processing: 'قيد المعالجة',
        active: 'نشط',
        failed: 'فشل رفعه',
        'changed since upload': 'تغير بعد الرفع'
      },
      inState: (n, state) => `${state} (${COUNT.ar.sections(n)})`,
      footer:
        'يعيد Lectrail كتابة هذه الصفحة كلما حفظ محاضرة من هذه الدورة: عدِّل ملاحظات المحاضرات، لا هذه الصفحة.'
    },
    export: {
      intro:
        'قاعدة معرفة للدورة، مجمّعة من جلسات الدروس المحفوظة. التغطية جزئية، ولا تشمل الدروس الناقصة ولا المقاطع التي لم تُرصد.',
      compared: 'قورنت بالمخطط المقدم، وتبقى تغطية الأدلة جزئية.',
      unverified: 'لا يوجد مخطط مؤكد للدورة، لذلك لا يمكن تقدير اكتمالها.',
      missing: 'دروس ناقصة',
      lesson: n => `الدرس ${n}`,
      source: 'المصدر',
      session: 'الجلسة',
      visual: 'صورة عند',
      captions: 'أدلة من الترجمة النصية',
      gaps: 'فجوات الالتقاط',
      tagline: 'حدِّد اللحظة. احتفظ بالملاحظة.',
      partial:
        'تغطية جزئية: جلسات الدروس المحفوظة فقط، وأدلة الترجمة النصية الملتقطة أو المستوردة. المحتوى الناقص غير مشمول.',
      noneMissing: 'لا دروس ناقصة مقارنة بالمخطط المقدم، وهذا لا يثبت اكتمال المحتوى.',
      open: 'فتح الدرس'
    }
  },
  fr: {
    code: 'fr',
    dir: 'ltr',
    // French sets a no-break space before a colon and a semicolon.
    colon: '\u00a0:',
    comma: ', ',
    platforms: { local: 'Source locale' },
    headings: {
      summary: 'Résumé',
      ideas: 'Idées clés',
      code: 'Code',
      screenshots: 'Mes captures d’écran',
      terms: 'Termes clés',
      questions: 'Questions de révision',
      doubts: 'À vérifier',
      related: 'Notes liées',
      own: 'Mes notes'
    },
    noNotes: 'Notes personnelles. Aucune note d’étude n’a été générée par l’IA.',
    page: n => `Page ${n}`,
    passage: n => `Passage ${n}`,
    image: 'Image',
    imageAt: at => `Image à ${at}`,
    embedded: 'Contenu intégré',
    myScreenshot: 'Ma capture d’écran',
    mySnip: 'Mon extrait d’écran',
    screenOnly: 'D’après l’écran seulement, sans narration.',
    edited: 'Modifié par l’apprenant\u00a0; les références aux sources sont conservées.',
    evidence: 'Sources',
    versions: n => `dernière de ${n} versions`,
    source: {
      intro:
        'Notes d’étude sur une section d’un cours en ligne, rédigées par Lectrail pour Gemini Notebook.',
      course: 'Cours',
      platform: 'Plateforme',
      category: 'Catégorie',
      learningPath: 'Parcours d’apprentissage',
      section: 'Section',
      part: 'Partie',
      lectures: 'Leçons',
      inTitle: n => `(partie ${n})`,
      split: n =>
        `${n}\u00a0; la section est trop longue pour une seule source, elle est donc répartie entre les leçons`,
      draft: '(brouillon)',
      ownWords: 'Les mots de l’apprenant, pas ceux de la leçon.',
      legend:
        'Les temps entre crochets, comme [7:40], sont des moments de la vidéo de la leçon. Les images sont décrites en mots entre crochets.',
      legendOwn:
        'Le texte sous «\u00a0Mes notes\u00a0» est celui de l’apprenant, pas celui de la leçon.',
      legendDraft: 'Une leçon marquée (brouillon) peut encore recevoir des notes.'
    },
    deck: {
      title: '(cartes mémoire)',
      intro:
        'Cartes mémoire rédigées par Lectrail à partir des termes clés et des questions de révision de cette section, pour le module Spaced Repetition d’Obsidian. Lectrail réécrit ce fichier quand les notes changent et conserve le calendrier de révision de chaque carte.',
      lecture: 'Leçon'
    },
    index: {
      progress: 'Progression',
      noted: (noted, known) => `${COUNT.fr.lecturesNoted(noted)} sur ${known}`,
      drafts: n => `, dont ${n} encore en brouillon`,
      none: 'Aucune leçon répertoriée pour l’instant',
      more: counted('fr', {
        one: '{n} autre leçon pas encore répertoriée',
        other: '{n} autres leçons pas encore répertoriées'
      }),
      unlisted: counted('fr', {
        one: '{n} leçon pas encore répertoriée',
        other: '{n} leçons pas encore répertoriées'
      }),
      status: { draft: 'brouillon', final: 'final' },
      states: {
        queued: 'en attente',
        uploading: 'en cours d’envoi',
        processing: 'en cours de traitement',
        active: 'active',
        failed: 'en échec',
        'changed since upload': 'modifiée depuis l’envoi'
      },
      inState: (n, state) => `${state} (${COUNT.fr.sections(n)})`,
      footer:
        'Lectrail réécrit cette page chaque fois qu’il enregistre une leçon de ce cours\u00a0: modifiez les notes des leçons, pas cette page.'
    },
    export: {
      intro:
        'Base de connaissances du cours, assemblée à partir des sessions de leçons enregistrées. La couverture est partielle\u00a0; les leçons manquantes et les passages non observés ne sont pas inclus.',
      compared: 'Comparé au plan fourni\u00a0; la couverture des sources reste partielle.',
      unverified: 'Aucun plan de cours vérifié. L’exhaustivité du cours ne peut pas être évaluée.',
      missing: 'Leçons manquantes',
      lesson: n => `Leçon ${n}`,
      source: 'Source',
      session: 'Session',
      visual: 'Image à',
      captions: 'Sous-titres sources',
      gaps: 'Interruptions de la capture',
      tagline: 'Marquez l’instant. Gardez la note.',
      partial:
        'Couverture partielle\u00a0: seulement les sessions de leçons enregistrées et les sous-titres capturés ou importés. Le contenu manquant n’est pas inclus.',
      noneMissing:
        'Aucune leçon manquante par rapport au plan fourni\u00a0; cela ne garantit pas la couverture du contenu.',
      open: 'Ouvrir la leçon'
    }
  },
  es: {
    code: 'es',
    dir: 'ltr',
    colon: ':',
    comma: ', ',
    platforms: { local: 'Fuente local' },
    headings: {
      summary: 'Resumen',
      ideas: 'Ideas clave',
      code: 'Código',
      screenshots: 'Mis capturas de pantalla',
      terms: 'Términos clave',
      questions: 'Preguntas de repaso',
      doubts: 'Por verificar',
      related: 'Notas relacionadas',
      own: 'Mis notas'
    },
    noNotes: 'Notas personales. No se han generado notas de estudio con IA.',
    page: n => `Página ${n}`,
    passage: n => `Pasaje ${n}`,
    image: 'Imagen',
    imageAt: at => `Imagen en ${at}`,
    embedded: 'Contenido incrustado',
    myScreenshot: 'Mi captura de pantalla',
    mySnip: 'Mi recorte',
    screenOnly: 'Solo de la pantalla, sin narración.',
    edited: 'Editado por el estudiante; se conservan las referencias a la fuente.',
    evidence: 'Evidencias',
    versions: n => `última de ${n} versiones`,
    source: {
      intro:
        'Notas de estudio sobre una sección de un curso en línea, escritas por Lectrail para Gemini Notebook.',
      course: 'Curso',
      platform: 'Plataforma',
      category: 'Categoría',
      learningPath: 'Ruta de aprendizaje',
      section: 'Sección',
      part: 'Parte',
      lectures: 'Clases',
      inTitle: n => `(parte ${n})`,
      split: n =>
        `${n}; la sección es demasiado larga para una sola fuente, así que está repartida entre clases`,
      draft: '(borrador)',
      ownWords: 'Palabras del propio estudiante, no de la clase.',
      legend:
        'Los tiempos entre corchetes, como [7:40], son momentos del vídeo de esa clase. Las imágenes se describen con palabras entre corchetes.',
      legendOwn: 'El texto bajo «Mis notas» es del propio estudiante, no de la clase.',
      legendDraft: 'Una clase marcada (borrador) todavía puede recibir más notas.'
    },
    deck: {
      title: '(tarjetas de memoria)',
      intro:
        'Tarjetas de memoria escritas por Lectrail a partir de los términos clave y las preguntas de repaso de esta sección, para el complemento Spaced Repetition de Obsidian. Lectrail reescribe este archivo cuando cambian las notas y conserva el calendario de repaso de cada tarjeta.',
      lecture: 'Clase'
    },
    index: {
      progress: 'Progreso',
      noted: (noted, known) => `${noted} de ${COUNT.es.lectures(known)} con notas`,
      drafts: n => `, ${n} todavía en borrador`,
      none: 'Todavía no hay clases en la lista',
      more: counted('es', {
        one: '{n} clase más todavía sin listar',
        other: '{n} clases más todavía sin listar'
      }),
      unlisted: n => `${COUNT.es.lectures(n)} todavía sin listar`,
      status: { draft: 'borrador', final: 'final' },
      states: {
        queued: 'en cola',
        uploading: 'subiendo',
        processing: 'procesando',
        active: 'activa',
        failed: 'con error',
        'changed since upload': 'cambiada desde la subida'
      },
      inState: (n, state) => `${state} (${COUNT.es.sections(n)})`,
      footer:
        'Lectrail reescribe esta página cada vez que guarda una clase de este curso: edita las notas de las clases, no esta página.'
    },
    export: {
      intro:
        'Base de conocimiento del curso, reunida a partir de las sesiones de clases guardadas. La cobertura es parcial; las clases que faltan y los fragmentos no observados no están incluidos.',
      compared:
        'Comparado con el esquema proporcionado; la cobertura de las evidencias sigue siendo parcial.',
      unverified: 'No hay un esquema verificado del curso. No se puede evaluar si está completo.',
      missing: 'Clases que faltan',
      lesson: n => `Clase ${n}`,
      source: 'Fuente',
      session: 'Sesión',
      visual: 'Imagen en',
      captions: 'Evidencias de los subtítulos',
      gaps: 'Interrupciones de la captura',
      tagline: 'Marca el momento. Guarda la nota.',
      partial:
        'Cobertura parcial: solo las sesiones de clases guardadas y los subtítulos capturados o importados. El contenido que falta no está incluido.',
      noneMissing:
        'No falta ninguna clase del esquema proporcionado; esto no certifica la cobertura del contenido.',
      open: 'Abrir la clase'
    }
  },
  de: {
    code: 'de',
    dir: 'ltr',
    colon: ':',
    comma: ', ',
    platforms: { local: 'Lokale Quelle' },
    headings: {
      summary: 'Zusammenfassung',
      ideas: 'Kernideen',
      code: 'Code',
      screenshots: 'Meine Screenshots',
      terms: 'Schlüsselbegriffe',
      questions: 'Wiederholungsfragen',
      doubts: 'Zu überprüfen',
      related: 'Verwandte Notizen',
      own: 'Meine Notizen'
    },
    noNotes: 'Persönliche Notizen. Es wurden keine KI-Lernnotizen erstellt.',
    page: n => `Seite ${n}`,
    passage: n => `Textstelle ${n}`,
    image: 'Bild',
    imageAt: at => `Bild bei ${at}`,
    embedded: 'Eingebettet',
    myScreenshot: 'Mein Screenshot',
    mySnip: 'Mein Ausschnitt',
    screenOnly: 'Nur vom Bildschirm, ohne gesprochenen Text.',
    edited: 'Selbst bearbeitet; Quellenverweise bleiben erhalten.',
    evidence: 'Belege',
    versions: n => `letzte von ${n} Versionen`,
    source: {
      intro:
        'Lernnotizen zu einem Abschnitt eines Onlinekurses, geschrieben von Lectrail für Gemini Notebook.',
      course: 'Kurs',
      platform: 'Plattform',
      category: 'Kategorie',
      learningPath: 'Lernpfad',
      section: 'Abschnitt',
      part: 'Teil',
      lectures: 'Lektionen',
      inTitle: n => `(Teil ${n})`,
      split: n =>
        `${n}; der Abschnitt ist zu lang für eine einzige Quelle und deshalb zwischen Lektionen aufgeteilt`,
      draft: '(Entwurf)',
      ownWords: 'Eigene Worte der lernenden Person, nicht aus der Lektion.',
      legend:
        'Zeiten in eckigen Klammern, wie [7:40], sind Stellen im Video der jeweiligen Lektion. Bilder sind in eckigen Klammern in Worten beschrieben.',
      legendOwn:
        'Text unter „Meine Notizen“ stammt von der lernenden Person, nicht aus der Lektion.',
      legendDraft: 'Eine mit (Entwurf) markierte Lektion kann noch weitere Notizen erhalten.'
    },
    deck: {
      title: '(Karteikarten)',
      intro:
        'Karteikarten, die Lectrail aus den Schlüsselbegriffen und Wiederholungsfragen dieses Abschnitts geschrieben hat, für das Obsidian-Plugin Spaced Repetition. Lectrail schreibt diese Datei neu, wenn sich die Notizen ändern, und behält den Wiederholungsplan jeder Karte bei.',
      lecture: 'Lektion'
    },
    index: {
      progress: 'Fortschritt',
      noted: (noted, known) => `${noted} von ${COUNT.de.lectures(known)} mit Notizen`,
      drafts: n => `, davon ${n} noch im Entwurf`,
      none: 'Noch keine Lektionen aufgeführt',
      more: counted('de', {
        one: '{n} weitere Lektion noch nicht aufgeführt',
        other: '{n} weitere Lektionen noch nicht aufgeführt'
      }),
      unlisted: n => `${COUNT.de.lectures(n)} noch nicht aufgeführt`,
      status: { draft: 'Entwurf', final: 'final' },
      states: {
        queued: 'in der Warteschlange',
        uploading: 'wird hochgeladen',
        processing: 'wird verarbeitet',
        active: 'aktiv',
        failed: 'fehlgeschlagen',
        'changed since upload': 'seit dem Upload geändert'
      },
      inState: (n, state) => `${state} (${COUNT.de.sections(n)})`,
      footer:
        'Lectrail schreibt diese Seite jedes Mal neu, wenn es eine Lektion dieses Kurses speichert: Bearbeite die Notizen der Lektionen, nicht diese Seite.'
    },
    export: {
      intro:
        'Wissenssammlung zum Kurs, zusammengestellt aus gespeicherten Lektionssitzungen. Die Abdeckung ist unvollständig; fehlende Lektionen und nicht beobachtete Abschnitte sind nicht enthalten.',
      compared:
        'Mit der angegebenen Gliederung verglichen; die Abdeckung der Belege bleibt unvollständig.',
      unverified:
        'Keine geprüfte Kursgliederung. Die Vollständigkeit des Kurses lässt sich nicht beurteilen.',
      missing: 'Fehlende Lektionen',
      lesson: n => `Lektion ${n}`,
      source: 'Quelle',
      session: 'Sitzung',
      visual: 'Bild bei',
      captions: 'Belege aus den Untertiteln',
      gaps: 'Lücken in der Aufnahme',
      tagline: 'Markiere den Moment. Behalte die Notiz.',
      partial:
        'Unvollständige Abdeckung: nur gespeicherte Lektionssitzungen und erfasste oder importierte Untertitel. Fehlende Inhalte sind nicht enthalten.',
      noneMissing:
        'Keine fehlenden Einträge in der angegebenen Gliederung; das belegt nicht, dass die Inhalte abgedeckt sind.',
      open: 'Lektion öffnen'
    }
  },
  pt: {
    code: 'pt',
    dir: 'ltr',
    colon: ':',
    comma: ', ',
    platforms: { local: 'Fonte local' },
    headings: {
      summary: 'Resumo',
      ideas: 'Ideias principais',
      code: 'Código',
      screenshots: 'Minhas capturas de tela',
      terms: 'Termos-chave',
      questions: 'Perguntas de revisão',
      doubts: 'A verificar',
      related: 'Notas relacionadas',
      own: 'Minhas notas'
    },
    noNotes: 'Notas pessoais. Nenhuma nota de estudo foi gerada por IA.',
    page: n => `Página ${n}`,
    passage: n => `Trecho ${n}`,
    image: 'Imagem',
    imageAt: at => `Imagem em ${at}`,
    embedded: 'Conteúdo incorporado',
    myScreenshot: 'Minha captura de tela',
    mySnip: 'Meu recorte',
    screenOnly: 'Apenas da tela, sem narração.',
    edited: 'Editado pelo estudante; as referências à fonte foram mantidas.',
    evidence: 'Evidências',
    versions: n => `última de ${n} versões`,
    source: {
      intro:
        'Notas de estudo sobre uma seção de um curso on-line, escritas pelo Lectrail para o Gemini Notebook.',
      course: 'Curso',
      platform: 'Plataforma',
      category: 'Categoria',
      learningPath: 'Trilha de aprendizagem',
      section: 'Seção',
      part: 'Parte',
      lectures: 'Aulas',
      inTitle: n => `(parte ${n})`,
      split: n =>
        `${n}; a seção é longa demais para uma única fonte, por isso está dividida entre aulas`,
      draft: '(rascunho)',
      ownWords: 'Palavras do próprio estudante, não da aula.',
      legend:
        'Os tempos entre colchetes, como [7:40], são momentos do vídeo daquela aula. As imagens são descritas em palavras entre colchetes.',
      legendOwn: 'O texto em “Minhas notas” é do próprio estudante, não da aula.',
      legendDraft: 'Uma aula marcada (rascunho) ainda pode receber mais notas.'
    },
    deck: {
      title: '(cartões de memória)',
      intro:
        'Cartões de memória escritos pelo Lectrail a partir dos termos-chave e das perguntas de revisão desta seção, para o plugin Spaced Repetition do Obsidian. O Lectrail reescreve este arquivo quando as notas mudam e mantém o cronograma de revisão de cada cartão.',
      lecture: 'Aula'
    },
    index: {
      progress: 'Progresso',
      noted: (noted, known) => `${noted} de ${COUNT.pt.lectures(known)} com notas`,
      drafts: n => `, ${n} ainda em rascunho`,
      none: 'Nenhuma aula listada ainda',
      more: counted('pt', {
        one: 'mais {n} aula ainda não listada',
        other: 'mais {n} aulas ainda não listadas'
      }),
      unlisted: counted('pt', {
        one: '{n} aula ainda não listada',
        other: '{n} aulas ainda não listadas'
      }),
      status: { draft: 'rascunho', final: 'final' },
      states: {
        queued: 'na fila',
        uploading: 'enviando',
        processing: 'processando',
        active: 'ativa',
        failed: 'com falha',
        'changed since upload': 'alterada desde o envio'
      },
      inState: (n, state) => `${state} (${COUNT.pt.sections(n)})`,
      footer:
        'O Lectrail reescreve esta página sempre que salva uma aula deste curso: edite as notas das aulas, não esta página.'
    },
    export: {
      intro:
        'Base de conhecimento do curso, reunida a partir das sessões de aulas salvas. A cobertura é parcial; aulas ausentes e trechos não observados não estão incluídos.',
      compared: 'Comparado com o roteiro fornecido; a cobertura das evidências ainda é parcial.',
      unverified:
        'Nenhum roteiro verificado do curso. Não é possível avaliar se ele está completo.',
      missing: 'Aulas ausentes',
      lesson: n => `Aula ${n}`,
      source: 'Fonte',
      session: 'Sessão',
      visual: 'Imagem em',
      captions: 'Evidências das legendas',
      gaps: 'Falhas na captura',
      tagline: 'Marque o momento. Guarde a nota.',
      partial:
        'Cobertura parcial: apenas sessões de aulas salvas e legendas capturadas ou importadas. O conteúdo ausente não está incluído.',
      noneMissing:
        'Nenhuma aula ausente em relação ao roteiro fornecido; isso não certifica a cobertura do conteúdo.',
      open: 'Abrir a aula'
    }
  }
});
/**
 * A language's words for a saved note.
 *
 * @param {string} [language] A typed Note language.
 * @returns {object} Its table.
 */
export const noteTexts = language => TEXTS[noteLanguage(language)];
/** Every language's words, to recognise text Lectrail wrote in any of them. */
export const ALL_NOTE_TEXTS = Object.freeze(Object.values(TEXTS));

/**
 * The language of a document about several lectures (a section's source or deck, _Course.md, a
 * course export), from each lecture's own Note language: the one most of them have, the first of
 * those on a tie. It depends on the lectures alone, so the document doesn't change with the lecture
 * that happened to be saved last.
 *
 * @param {string[]} languages Each lecture's Note language.
 * @returns {string} The code; 'en' for no lectures.
 */
export function mainLanguage(languages) {
  const counts = new Map();
  for (const language of languages.map(noteLanguage))
    counts.set(language, (counts.get(language) || 0) + 1);
  return [...counts].reduce((a, b) => (b[1] > a[1] ? b : a), ['en', 0])[0];
}

/**
 * An image or an embedded note as words in brackets: [Image at 7:40: its caption].
 *
 * @param {{ colon: string }} say The note's words.
 * @param {string} what What it is, such as "Image at 7:40".
 * @param {string} [words=''] Its caption.
 * @returns {string} The bracketed text.
 */
export const inWords = (say, what, words = '') =>
  `[${what}${words ? `${say.colon} ${words}` : ''}]`;
/**
 * A label in bold, with its colon inside: **Course:**
 *
 * @param {{ colon: string }} say The note's words.
 * @param {string} label The label.
 * @returns {string} Markdown.
 */
export const boldLabel = (say, label) => `**${label}${say.colon}**`;
