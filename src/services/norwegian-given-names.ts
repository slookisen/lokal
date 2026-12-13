/**
 * Static list of common Norwegian given names (male and female), written from
 * SSB-style frequency lists (most common names among the living population and
 * among newborns of recent decades). Used by the deterministic about-text
 * write-control (about-text-guard.ts, reason `about_names_person`;
 * dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, skive 1).
 *
 * Stored in their canonical spelling (initial capital). Deliberately left OUT:
 * names that in RFB texts mostly mean something else — "Tine" (the dairy),
 * "Frøya" (the island municipality), "Lena" (the place in Toten).
 *
 * AMBIGUOUS_GIVEN_NAMES: names that are also ordinary Norwegian words, months,
 * pronouns etc. ("Per kilo", "Hans gård", "Dag", "Stein", "Mai", "August"). They
 * count as a person's name only when they are NOT the first word of a sentence.
 * Every ambiguous name is also in NORWEGIAN_GIVEN_NAMES.
 */

const MALE = [
  "Adrian", "Aksel", "Alexander", "Alf", "Amund", "Anders", "Andreas", "Arild", "Arne", "Arnfinn",
  "Arve", "Arvid", "Asbjørn", "Aslak", "Asle", "Atle", "Audun", "August", "Bendik", "Benjamin",
  "Bent", "Birger", "Bjarne", "Bjarte", "Bjørn", "Bjørnar", "Bo", "Brage", "Brede", "Bror",
  "Bård", "Carl", "Christian", "Christoffer", "Dag", "Dagfinn", "Daniel", "David", "Edvard", "Egil",
  "Eigil", "Eilif", "Einar", "Eirik", "Eivind", "Elias", "Emil", "Endre", "Erik", "Erlend",
  "Erling", "Eskil", "Espen", "Even", "Filip", "Finn", "Frank", "Fredrik", "Fridtjof", "Frode",
  "Gaute", "Geir", "Gisle", "Gjermund", "Glenn", "Gudmund", "Gunnar", "Gustav", "Guttorm", "Haakon",
  "Hallgeir", "Hallvard", "Halvard", "Halvor", "Hans", "Harald", "Helge", "Henning", "Henrik", "Herman",
  "Hermann", "Hilmar", "Håkon", "Håvard", "Inge", "Ingolf", "Ingvar", "Isak", "Ivar", "Iver",
  "Jakob", "Jacob", "Jan", "Jarle", "Jens", "Joakim", "Johan", "Johannes", "John", "Jon",
  "Jonas", "Jone", "Jo", "Jostein", "Julius", "Jørgen", "Jørn", "Kai", "Karl", "Kenneth",
  "Kim", "Kjell", "Kjetil", "Knut", "Kolbjørn", "Kristen", "Kristian", "Kristoffer", "Kåre", "Lars",
  "Lasse", "Leif", "Leiv", "Ludvig", "Lukas", "Mads", "Magne", "Magnus", "Marius", "Markus",
  "Martin", "Martinus", "Mathias", "Mats", "Michael", "Mikael", "Mikkel", "Mons", "Morten", "Nikolai",
  "Nils", "Njål", "Noah", "Odd", "Oddbjørn", "Oddmund", "Oddvar", "Ola", "Olaf", "Olav",
  "Ole", "Oliver", "Olve", "Oskar", "Ottar", "Paal", "Paul", "Peder", "Per", "Peter",
  "Petter", "Pål", "Ragnar", "Rasmus", "Reidar", "Rein", "Rikard", "Robert", "Roald", "Roar",
  "Rolf", "Rolv", "Ronny", "Rune", "Runar", "Sander", "Sebastian", "Severin", "Sigbjørn", "Sigmund",
  "Sigurd", "Sigve", "Simen", "Simon", "Sindre", "Sjur", "Snorre", "Sondre", "Steffen", "Stein",
  "Steinar", "Stian", "Stig", "Storm", "Sturla", "Svein", "Sveinung", "Svend", "Sverre", "Ståle",
  "Tage", "Tarjei", "Teodor", "Terje", "Theodor", "Thomas", "Thor", "Thorvald", "Tobias", "Tom",
  "Tor", "Torbjørn", "Tore", "Torfinn", "Torgeir", "Torkel", "Torleif", "Tormod", "Torstein", "Trond",
  "Truls", "Trygve", "Ulf", "Ulrik", "Ulv", "Valdemar", "Vebjørn", "Vegar", "Vegard", "Vemund",
  "Vetle", "Vidar", "Viktor", "Vilhelm", "William", "Yngve", "Øivind", "Ørjan", "Ørn", "Ørnulf",
  "Øystein", "Øyvind", "Åge", "Åsmund", "Ask", "Eik",
];

const FEMALE = [
  "Agnes", "Aina", "Alma", "Amalie", "Anita", "Ann", "Anna", "Anne", "Anette", "Ane",
  "Astrid", "Aud", "Aurora", "Bente", "Bergljot", "Berit", "Birgit", "Birgitte", "Bjørg", "Bjørk",
  "Borghild", "Brit", "Britt", "Camilla", "Cathrine", "Cecilie", "Dagny", "Dagrun", "Eli", "Elin",
  "Elisabeth", "Elise", "Ella", "Ellen", "Ellinor", "Elsa", "Else", "Embla", "Emilie", "Emma",
  "Erle", "Ester", "Eva", "Frida", "Frøydis", "Gerd", "Gjertrud", "Grete", "Gro", "Gry",
  "Gudrun", "Gunhild", "Gunn", "Gunnhild", "Gunvor", "Guri", "Guro", "Gyda", "Halldis", "Hanne",
  "Hedda", "Hedvig", "Hege", "Heidi", "Helene", "Helga", "Herdis", "Hilde", "Hildegunn", "Hjørdis",
  "Ida", "Inga", "Inger", "Ingeborg", "Ingrid", "Ingunn", "Ingvild", "Irene", "Iris", "Jenny",
  "Johanne", "Jorid", "Jorunn", "Julie", "Kaja", "Karen", "Kari", "Karianne", "Karin", "Karoline",
  "Kathrine", "Katrine", "Kirsten", "Kirsti", "Kjersti", "Kristin", "Kristine", "Laila", "Lene", "Lill",
  "Lillian", "Lin", "Lind", "Linda", "Line", "Linn", "Linnea", "Lisbeth", "Lise", "Liss",
  "Liv", "Live", "Lykke", "Magnhild", "Mai", "Maja", "Mali", "Malin", "Maren", "Margit",
  "Margrethe", "Mari", "Maria", "Mariann", "Marianne", "Marie", "Marit", "Martha", "Marthe", "Mathilde",
  "Merete", "Mette", "Mia", "Mona", "Monica", "Nanna", "Nina", "Nora", "Norunn", "Oda",
  "Oddny", "Olivia", "Oline", "Petra", "Ragna", "Ragnfrid", "Ragnhild", "Rakel", "Randi", "Rannveig",
  "Ranveig", "Rebekka", "Reidun", "Rigmor", "Ronja", "Rose", "Ruth", "Saga", "Sanna", "Sara",
  "Selma", "Signe", "Sigrid", "Sigrun", "Silje", "Siri", "Sissel", "Siv", "Sofie", "Sol",
  "Solbjørg", "Solfrid", "Solveig", "Steinunn", "Stine", "Sunniva", "Svanhild", "Sylvi", "Sylvia", "Synne",
  "Synnøve", "Sølvi", "Thea", "Tiril", "Tone", "Tonje", "Tora", "Tordis", "Torhild", "Toril",
  "Torill", "Torunn", "Tove", "Trine", "Trude", "Turid", "Tuva", "Unni", "Vera", "Veronica",
  "Vibeke", "Victoria", "Vigdis", "Vilde", "Vår", "Wenche", "Ylva", "Øydis", "Åsa", "Åse",
  "Åshild", "Åslaug", "Ågot",
];

/** Names that are also ordinary words / months / pronouns: a name only mid-sentence. */
const AMBIGUOUS = [
  "Ane", "Ask", "August", "Bjørk", "Bjørn", "Bo", "Brede", "Bror", "Dag", "Eik",
  "Endre", "Finn", "Gro", "Gry", "Hans", "Inga", "Iris", "Jo", "Kai", "Kristen",
  "Lin", "Lind", "Line", "Liv", "Lykke", "Mai", "Mette", "Odd", "Per", "Rein",
  "Rose", "Rune", "Saga", "Siv", "Sol", "Stein", "Stig", "Storm", "Tom", "Tone",
  "Tor", "Ulv", "Vår", "Ørn",
];

export const NORWEGIAN_GIVEN_NAMES: ReadonlySet<string> = new Set([...MALE, ...FEMALE]);
export const AMBIGUOUS_GIVEN_NAMES: ReadonlySet<string> = new Set(AMBIGUOUS);
