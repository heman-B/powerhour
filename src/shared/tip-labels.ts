// What the screens show for a sales-knowledge tip: a German label per tip, keyed by its exact English heading
// (the AI reads and names the English tips; tip_name stays English). An opener also gets a German spoken line.
// A heading not listed here shows in English. The keys below match the sample tips in src/server/fixtures/tips; keep them in step with your own knowledge folder.

interface TipGerman {
  label: string;
  words?: string; // openers.md only: the line to say when the firm has no prep card
  brief?: { how: string; say: string }; // call-file tips: the briefing's two short lines (the move, the spoken line), ≤ 120 chars each
}

export const TIP_GERMAN: Record<string, TipGerman> = {
  // cold-calls.md
  "Cold-call frame: intro, hook, close": {
    label: "Kaltanruf-Gerüst: Begrüßung, Aufhänger, Schluss",
    brief: {
      how: "Begrüßung, Aufhänger, Schluss. In der ersten Minute zählt der Mensch am Hörer mehr als das Produkt.",
      say: "Mein Anruf kommt unerwartet – ich fasse mich ganz kurz.",
    },
  },
  "Calm start: breathe, stand tall, aim for a talk, not a booking": {
    label: "Ruhig starten: tief durchatmen, aufrecht stehen, erst nur ein Gespräch wollen, noch keinen Termin",
    brief: {
      how: "Aufregung ist normal: tief atmen, aufstehen. Ziel ist ein erstes Gespräch, noch kein Termin.",
      say: "Mir geht es heute nur darum zu verstehen, wie bei Ihnen die Fahrtouren entstehen.",
    },
  },
  "Voice and pace: your own voice, no up-talk, a little slower": {
    label: "Stimme und Tempo: natürlich klingen, am Satzende die Stimme senken, ruhiger sprechen",
    brief: {
      how: "Mit der eigenen Stimme sprechen, Satzenden nicht anheben, lächeln und das Tempo etwas drosseln.",
      say: "Hier spricht [Ihr Name] von [Ihre Firma]. Darf ich Ihnen in einem Satz sagen, worum es geht?",
    },
  },
  "Peer problems first: after the yes, describe what similar firms find hard, not your product": {
    label: "Zuerst die Sorgen der Branche: nach dem Ja schildern, was ähnliche Betriebe plagt – kein Produktvortrag",
    brief: {
      how: "Nach dem Ja nichts verkaufen: schildern, was ähnliche Betriebe belastet, und zuhören, ob es passt.",
      say: "Bei Betrieben Ihrer Größe höre ich oft, dass [Problem]. Erleben Sie das ähnlich?",
    },
  },
  "Hook: put the problem with other firms first, then ask how it is for them": {
    label: "Aufhänger: das Problem erst bei anderen ansiedeln, dann nach der eigenen Lage fragen",
    brief: {
      how: "Vor Fremden gibt keiner gern eine Schwäche zu: das Problem bei ähnlichen Betrieben ansiedeln, dann fragen.",
      say: "Bei Betrieben wie Ihrem ist gerade [Problem] ein Thema – wie läuft das bei Ihnen?",
    },
  },
  "Close: recap, one customer story, then ask for a calendar": {
    label: "Schluss: Fazit ziehen, ein Kundenbeispiel, dann um einen Termin bitten",
    brief: {
      how: "Fazit ziehen („Fehlt noch etwas?“), ein Kundenbeispiel nennen, dann nach einem Termin fragen.",
      say: "Wir haben [Problem] besprochen. Fehlt noch etwas? Wann hätten Sie einen Termin im Kalender frei?",
    },
  },
  "Voicemail: reason, problem, proof, then point to the email": {
    label: "Mailbox: Anlass, Problem, Beleg – dann auf die E-Mail hinweisen",
    brief: {
      how: "Auf der Mailbox: Anlass, Problem, Beleg, dann auf die E-Mail hinweisen. Keinen Rückruf erbitten.",
      say: "Hier ist [Ihr Name]. Ich habe Ihnen zu [Thema] eine E-Mail gesendet – zurückrufen müssen Sie nicht.",
    },
  },

  // discovery.md
  "Follow the problem to what it costs them": { label: "Vom Problem zu den Kosten: Ursache, Belastung, Folgen" },
  "Look behind the first answer": { label: "Hinter die erste Antwort schauen" },
  "Say why you ask": { label: "Begründen, warum man fragt" },
  "Let a poor fit go early": { label: "Aktiv aussortieren" },
  "Ask which metric matters": { label: "Nach der entscheidenden Kennzahl fragen" },
  "Meeting opener: restate the purpose, the agenda, what they gain": { label: "Beginn des Termins: Zweck nennen, Ablauf skizzieren, den Nutzen für das Gegenüber zeigen" },

  // email-writing.md (the phone-tagged one)
  "End on an offer, not a request for time": { label: "Mit einem Angebot enden statt mit der Bitte um Zeit" },

  // methods.md
  "Name the doubt first: say what they may be thinking before they do": { label: "Den Zweifel vorwegnehmen: aussprechen, was das Gegenüber ohnehin denkt" },
  "Take it away: offer to leave, and let them pull you back": { label: "Rückzug anbieten: das Thema fallen lassen und sich zurückbitten lassen" },
  "Event, strain, proof: the three-part first message": { label: "Anlass, Reibung, Beleg: die erste Nachricht in drei Teilen" },

  // meeting-booking.md
  "Confirm three times: accepted invite, agenda restated, a note the day before": { label: "Dreimal absichern: Einladung bestätigt, Ablauf genannt, Hinweis am Vortag" },
  "Offer a site visit: ask to meet where the work happens": { label: "Vor-Ort-Termin vorschlagen: dort treffen, wo die Arbeit passiert" },

  // pricing-and-negotiation.md
  "Agree the buying steps before the price": { label: "Erst den Einkaufsweg klären, dann über den Preis reden" },
  "State the price, then stay silent": { label: "Preis nennen und dann nichts mehr sagen" },

  // gatekeeper.md
  "Respect the front desk: ask a favour, give context, stay honest": {
    label: "Die Zentrale als Kollegen sehen: um einen kleinen Gefallen bitten, Zusammenhang erklären, ehrlich bleiben",
    brief: {
      how: "Den Empfang wie Kollegen behandeln: um einen kleinen Gefallen bitten, ehrlich bleiben, ihre Zeit respektieren.",
      say: "Guten Tag, hier ist [Ihr Name]. Könnten Sie mir kurz weiterhelfen?",
    },
  },
  "No decision maker's name yet: ask for a favour, wait for the yes, then ask if the owner is in": {
    label: "Ohne Namen des Entscheiders: Hilfe erbitten, auf das Ja warten, dann fragen, ob der Inhaber im Haus ist",
    brief: {
      how: "Um Hilfe bitten, das Ja abwarten, einen Ortsbezug nennen, dann genau eine Frage: Ist der Chef im Haus?",
      say: "Haben Sie kurz einen Moment? … Wir betreuen schon [Firmen] in [Stadt]. [Ihr Name] hier – ist [Chef] zu sprechen?",
    },
  },
  "Name in hand: ask to be connected as if it were routine": {
    label: "Namen in der Hand: das Durchstellen ganz selbstverständlich erbitten",
    brief: {
      how: "Mit Namen: ruhig und selbstverständlich um Durchstellung bitten – das klappt etwa bei jedem dritten Anruf.",
      say: "Ich hätte gern Herrn [Name] gesprochen, bitte. Vielen Dank.",
    },
  },
  '"What is it about?": mention firms they recognise and leave your name for the boss': {
    label: "„Worum geht es?“: bekannte Betriebe vor Ort nennen und bitten, den Namen auszurichten",
    brief: {
      how: "Die eigene Firma nicht erklären: Betriebe nennen, die man dort kennt, und um Weitergabe des Namens bitten.",
      say: "Wir sind hier bei [A] und [B] im Boot. Richten Sie Herrn [Name] bitte aus: [Ihr Name] von [Ihre Firma].",
    },
  },
  '"He is out at the moment": thank them, ask for his return time, ask for the best way to reach him': {
    label: "„Er ist gerade nicht da“: bedanken, die Rückkehr erfragen, den besten Weg zu ihm erfragen",
    brief: {
      how: "Bedanken, um etwas Hilfe bitten, dann eine Frage: Wann ist er zurück, wie erreiche ich ihn am besten?",
      say: "Alles klar, danke. Wann ist Herr [Name] voraussichtlich zurück, damit ich es noch einmal versuchen kann?",
    },
  },
  '"Does he expect you?": do not claim yes, say you emailed him': {
    label: "„Erwartet er Sie?“: nicht behaupten, es sei so – sagen, dass Sie ihm gemailt haben",
    brief: {
      how: "Nicht schwindeln: die Frage würdigen, sagen, dass eine E-Mail an ihn ging, und um Weitergabe des Namens bitten.",
      say: "Berechtigte Frage. Ich habe Herrn [Name] bereits gemailt. Bitte sagen Sie ihm, dass [Ihr Name] sich gemeldet hat?",
    },
  },
  "Call screening on a smartphone: say your name plus the problem topic, nothing else": {
    label: "Anruffilter am Handy: nur Name und Stichwort zum Problem, sonst nichts",
    brief: {
      how: "Beim Anruffilter nur Namen plus Problemstichwort: weder vorstellen noch pitchen, nicht „Kaltanruf“ sagen.",
      say: "[Ihr Name]. [Problemthema], [konkreter Bezug zur Firma].",
    },
  },

  // objections.md
  "Pattern recognition: early objections are reflexes, late ones are real": {
    label: "Muster erkennen: frühe Einwände sind Reflex, späte meinen es ernst",
    brief: {
      how: "Frühe Einwände sind Reflexe, keine echten Gründe – nicht daran festbeißen. Späte verlangen eine Antwort.",
      say: "Das höre ich am Anfang eines Gesprächs häufig – völlig nachvollziehbar.",
    },
  },
  "Acknowledge first: say what you heard, then offer one relevant line": {
    label: "Erst aufnehmen: wiedergeben, was man gehört hat, dann einen passenden Satz anbieten",
    brief: {
      how: "Kurz würdigen, wie der andere gerade dasteht, dann einen Satz anbieten, der für ihn Bedeutung hat.",
      say: "Ich habe Sie wohl mitten in der Arbeit erwischt – kein Problem. Nur ein Gedanke noch, dann lege ich auf: …",
    },
  },
  '"Not interested": acknowledge, one relevant line, one question': {
    label: "„Kein Interesse“: Verständnis zeigen, ein passender Satz, eine Frage",
    brief: {
      how: "Verständnis zeigen, dann ein Satz zu Problem oder Anlass, abschließend eine Frage.",
      say: "Kein Problem. Betriebe Ihrer Art erzählen mir oft von [Problem]. Ist das bei Ihnen auch ein Thema?",
    },
  },
  '"I am busy right now": offer now or later today and agree the next step': {
    label: "„Ich bin gerade im Meeting“: Wahl lassen – jetzt oder später am Tag – und den nächsten Schritt festzurren",
    brief: {
      how: "Zwei Optionen geben: jetzt kurz oder später am Tag. Nie ohne feste Verabredung auflegen.",
      say: "Passt es kurz jetzt, oder melde ich mich nach Ihrem Meeting? … Gut, um 16 Uhr, ich plane fünf Minuten ein.",
    },
  },
  '"How did you get my number?": name the source, offer to delete it, then give the reason': {
    label: "„Woher haben Sie meine Nummer?“: die Quelle offenlegen, Löschung anbieten, dann den Anlass nennen",
    brief: {
      how: "Die tatsächliche Quelle offen nennen, Löschung anbieten, danach direkt den Grund sagen und um eine Minute bitten.",
      say: "Berechtigte Frage – sie steht im [Impressum/Handelsregister]. Gern lösche ich sie. Mein Anlass: [Grund].",
    },
  },
  '"Just email me": ask one question first, then ask for a short call': {
    label: "„Mailen Sie mir einfach etwas“: erst eine Frage stellen, dann um ein kurzes Telefonat bitten",
    brief: {
      how: "Mail zusagen, vorher eine Frage zum Problem; danach ein kurzes Gespräch anbieten, sonst fünf Minuten für die Absage.",
      say: "Mache ich. Damit es passt: Wie planen Sie Ihre Touren im Moment?",
    },
  },
  '"We have something in place": acknowledge, ask what it is, ask how they handle its weak side': {
    label: "„Wir haben da schon etwas“: würdigen, nachfragen, was es ist, nach der Schwachstelle fragen",
    brief: {
      how: "Erfreut reagieren, nach der Lösung fragen; eine Stärke und eine Schwäche nennen und nach der Schwäche fragen.",
      say: "Das freut mich, dass es bei Ihnen schon läuft. Womit arbeiten Sie denn?",
    },
  },
  "Price on a cold call: it depends on needs, give a peer result, offer to go through needs": {
    label: "Preis im Erstgespräch: richtet sich nach dem Bedarf, ein Beispiel ähnlicher Betriebe, den Bedarf gemeinsam klären",
    brief: {
      how: "Der Preis folgt dem Bedarf: das Ergebnis eines ähnlichen Betriebs nennen, dann anbieten, den Bedarf zu klären.",
      say: "Das richtet sich nach Ihrem Bedarf. Sollen wir einen Termin ausmachen, damit ich ein konkretes Angebot machen kann?",
    },
  },
  "Timing, priority, budget: make the objection the reason to meet": {
    label: "Zeitpunkt, Priorität, Budget: aus dem Einwand den Anlass für den Termin machen",
    brief: {
      how: "Den Einwand zum Termingrund machen: Keine Zeit? Dann zeigen, wo sich Zeit sparen lässt. Beim Budget genauso.",
      say: "Gerade deshalb melde ich mich: [Problem] kostet viele Teams spürbar Zeit.",
    },
  },

  // openers.md
  "Cold opener: ask for a moment, state the reason, then ask how they compare": {
    label: "Kaltanruf: Einstieg mit Erlaubnis, dann der Anlass, dann eine Vergleichsfrage",
    words: "Guten Tag Herr/Frau [Name], hier ist [Ihr Name] von [Ihre Firma]. Mein Anruf kommt unerwartet – darf ich Ihnen kurz erklären, weshalb ich ausgerechnet Sie anspreche? … [Ja] … Bei Betrieben Ihrer Größe höre ich oft, dass [Problem]. Wie ist das bei Ihnen?",
    brief: {
      how: "Anlass in den Einstieg legen, um eine Minute bitten; nach dem Ja: Anlass, Problem, ähnlicher Betrieb, Vergleichsfrage.",
      say: "Mir ist aufgefallen, dass Sie [Anlass]. Hier ist [Ihr Name] von [Ihre Firma] – haben Sie eine Minute für den Grund?",
    },
  },
  "Reviving a lost deal: bring up the last conversation, name their old problem, ask for a call-back": {
    label: "Verlorener Auftrag: ans letzte Gespräch anknüpfen, das frühere Problem nennen, einen Rückruf vorschlagen",
    words: "Guten Tag Herr/Frau [Name], wir haben im letzten Jahr über [Thema] gesprochen. Haben Sie einen Moment? … Damals ging es um [ihr Punkt]. Seitdem hat sich [Änderung] ergeben – darf ich mich dazu kurz bei Ihnen melden?",
  },
  'Drop the "bad time?" opener': {
    label: "Nicht fragen: „Störe ich gerade?“",
    words: "Am Anfang keine Sekunde darauf verwenden, wie es dem anderen gerade geht – sofort zum Anlass kommen.",
    brief: {
      how: "Nicht fragen, ob es ungelegen kommt: das klingt auswendig gelernt und kostet die wertvollsten Sekunden.",
      say: "Nicht erst nach dem Befinden fragen – direkt sagen, warum man anruft.",
    },
  },
  "Permission opener for new contacts: reason first, then ask for a minute": {
    label: "Einstieg mit Erlaubnis bei Neukontakten: erst der Anlass, dann um eine Minute bitten",
    words: "Guten Tag Herr/Frau [Name], [Ihr Name] von [Ihre Firma] – ich melde mich wegen [Anlass] bei Ihnen in [Stadt]. Haben Sie eine Minute? Ich halte es kurz.",
    brief: {
      how: "Bei Neukontakten den Anlass an den Anfang stellen und um Erlaubnis bitten. Zwei, drei passende Einstiege üben.",
      say: "Ich melde mich wegen [Grund]. [Ihr Name] von [Ihre Firma] – haben Sie kurz Zeit?",
    },
  },
  "Opener for existing customers: name a colleague and the shared problem": {
    label: "Einstieg für Bestandskunden: einen Kollegen und das gemeinsame Problem nennen",
    words: "Ich bin mit [Kollege] aus [Team] gerade an [Problem] dran. Haben Sie kurz Zeit?",
  },
  "Hypothesis opener: say the problem you suspect, ask if it is irrelevant, stay quiet": {
    label: "Vermutungs-Einstieg: das geahnte Problem ansprechen, fragen, ob es irrelevant ist, dann still sein",
    words: "Guten Tag Herr/Frau [Name], [Ihr Name] von [Ihre Firma]. Ich rufe an, weil ich bei Ihnen in [Stadt] [was Sie über die Firma wissen] gesehen habe. Betriebe Ihrer Größe verlieren mit [Problem] häufig noch zu viel Zeit. Falls das bei Ihnen gar nicht zutrifft, sagen Sie es mir einfach.",
    brief: {
      how: "Mit einer Annahme anrufen: das typische Problem solcher Betriebe nennen, „trifft nicht zu?“ fragen, dann schweigen.",
      say: "Ich melde mich, weil Sie [Anlass]. Vermutlich beschäftigt Sie dann [Problem]. Trifft das nicht zu, sagen Sie es bitte.",
    },
  },
  'Name, pause, then "I am calling to book a short meeting." — read the mood, then pitch or talk': {
    label: "Namen sagen, Pause, dann „Ich melde mich, um mit Ihnen kurz einen Termin zu finden.“ – Stimmung abwarten",
    words: "Herr/Frau [Name]? … [Ja?] … [Ihr Name] von [Ihre Firma] hier. Ich melde mich, um mit Ihnen kurz einen Termin zu finden.",
  },
};

export const tipLabel = (name: string): string => TIP_GERMAN[name]?.label ?? name;

// null = no German line for this tip: the screen falls back to the tip's English exact words.
export const tipWords = (name: string): string | null => TIP_GERMAN[name]?.words ?? null;

// null = no German brief: the briefing shows the label alone, never the long English lines.
export const tipBrief = (name: string): { how: string; say: string } | null => TIP_GERMAN[name]?.brief ?? null;
