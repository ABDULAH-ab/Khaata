import type { ExtractInput } from "@/lib/agent/extract";

type Entry = [type: string, customer: string, amount?: number];

export interface EvalCase {
  group: "english" | "roman-urdu" | "urdu-script" | "numbers" | "follow-up" | "after-save" | "unclear" | "held-out";
  message: string;
  history?: ExtractInput["history"];
  open?: ExtractInput["open"];
  saved?: ExtractInput["saved"];
  changesSaved?: true;
  /** Exact entries expected, in order. Descriptions are not scored. */
  actions?: Entry[];
  /** "type:customer" or "debtors:min_days". */
  queries?: string[];
  asks?: true;
  language?: "en" | "ur";
}

const charge = (customer: string, amount: number) =>
  ({ type: "charge", customer, amount, description: null }) as const;

export const cases: EvalCase[] = [
  // English
  { group: "english", message: "Ali took milk 150", actions: [["charge", "Ali", 150]], language: "en" },
  { group: "english", message: "Ali took milk 150, Sara paid her tab", actions: [["charge", "Ali", 150], ["settle", "Sara"]], language: "en" },
  { group: "english", message: "fatima payed 200 and usman got eggs for 320", actions: [["payment", "Fatima", 200], ["charge", "Usman", 320]] },
  { group: "english", message: "Bilal bought rice for 900 and gave me 400 of it", actions: [["charge", "Bilal", 900], ["payment", "Bilal", 400]] },
  { group: "english", message: "Zainab took soap 80 and oil 540", actions: [["charge", "Zainab", 80], ["charge", "Zainab", 540]] },
  { group: "english", message: "add new customer Kamran", actions: [["create_customer", "Kamran"]] },
  { group: "english", message: "Create customer Tariq, he took flour 1200", actions: [["create_customer", "Tariq"], ["charge", "Tariq", 1200]] },
  { group: "english", message: "remove Ahmed from the system", actions: [["delete_customer", "Ahmed"]] },
  { group: "english", message: "who owes me money?", queries: ["debtors:0"], language: "en" },
  { group: "english", message: "who is overdue?", queries: ["debtors:14"] },
  { group: "english", message: "how much does Sara owe?", queries: ["balance:Sara"] },
  { group: "english", message: "what has Ali Khan bought recently", queries: ["history:Ali Khan"] },

  // Roman Urdu. "X ne 200 diye" (paid) and "X ko 200 diye" (gave on credit) differ by one word.
  { group: "roman-urdu", message: "Ali ne 150 ka doodh liya", actions: [["charge", "Ali", 150]], language: "ur" },
  { group: "roman-urdu", message: "Sara ne 200 diye", actions: [["payment", "Sara", 200]], language: "ur" },
  { group: "roman-urdu", message: "Usman ko 300 ki cheeni di udhaar pe", actions: [["charge", "Usman", 300]] },
  { group: "roman-urdu", message: "fatima k khate me 450 likh do", actions: [["charge", "Fatima", 450]] },
  { group: "roman-urdu", message: "abdullah ne 100 wapis kr diye", actions: [["payment", "Abdullah", 100]] },
  { group: "roman-urdu", message: "Ahmed ka balance 0 krdo", actions: [["settle", "Ahmed"]] },
  { group: "roman-urdu", message: "zainab ne sara hisaab clear kar diya", actions: [["settle", "Zainab"]] },
  { group: "roman-urdu", message: "Bilal ne 500 ka saman liya aur 200 de diye", actions: [["charge", "Bilal", 500], ["payment", "Bilal", 200]] },
  { group: "roman-urdu", message: "ahmed ka record delete krdo", actions: [["delete_customer", "Ahmed"]] },
  { group: "roman-urdu", message: "Ali bhai ne anday liye 320 ke", actions: [["charge", "Ali bhai", 320]] },
  { group: "roman-urdu", message: "kis kis ne paise dene hain?", queries: ["debtors:0"], language: "ur" },
  { group: "roman-urdu", message: "sara ka kitna udhaar hai", queries: ["balance:Sara"] },
  { group: "roman-urdu", message: "naya customer banao Hamza", actions: [["create_customer", "Hamza"]] },

  // Urdu script
  { group: "urdu-script", message: "علی نے 150 کا دودھ لیا", actions: [["charge", "Ali", 150]], language: "ur" },
  { group: "urdu-script", message: "احمد نے 500 روپے دیے", actions: [["payment", "Ahmed", 500]], language: "ur" },

  // Numbers in words
  { group: "numbers", message: "Ali ne dedh sau ka doodh liya", actions: [["charge", "Ali", 150]] },
  { group: "numbers", message: "Sara ne dhai hazar jama karaye", actions: [["payment", "Sara", 2500]] },
  { group: "numbers", message: "usman paid 1.5k", actions: [["payment", "Usman", 1500]] },
  { group: "numbers", message: "Fatima ko sawa sau ki chai patti di", actions: [["charge", "Fatima", 125]] },
  { group: "numbers", message: "Bilal took 2 kg sugar for 340", actions: [["charge", "Bilal", 340]] },
  { group: "numbers", message: "Zainab took 3 breads, 90 rupees each", actions: [["charge", "Zainab", 270]] },

  // Using the conversation
  {
    group: "follow-up", message: "he also paid 50",
    history: [{ role: "user", content: "Bilal took bread 120" }, { role: "assistant", content: "Saved. Bilal Chaudhry owes Rs. 120." }],
    actions: [["payment", "Bilal", 50]],
  },
  {
    group: "follow-up", message: "Raza",
    open: { actions: [charge("Sara", 150), charge("Ali", 50)], question: "Which Ali: Ali Khan or Ali Raza?" },
    actions: [["charge", "Sara", 150], ["charge", "Ali Raza", 50]],
  },
  {
    group: "follow-up", message: "no it was 200",
    open: { actions: [charge("Sara", 150)], question: null },
    actions: [["charge", "Sara", 200]],
  },
  {
    group: "follow-up", message: "aur Usman ne 70 diye",
    open: { actions: [charge("Sara", 150)], question: null },
    actions: [["charge", "Sara", 150], ["payment", "Usman", 70]],
  },
  {
    group: "follow-up", message: "yes add",
    open: { actions: [charge("Kamran", 90)], question: "I don't have a customer called Kamran. Should I add them as new?" },
    actions: [["create_customer", "Kamran"], ["charge", "Kamran", 90]],
  },
  {
    group: "follow-up", message: "Sara wali entry hata do",
    open: { actions: [charge("Sara", 150), charge("Usman", 60)], question: null },
    actions: [["charge", "Usman", 60]],
  },

  // After a save: correct the saved entries, never repeat them
  {
    // The bug found on the live site.
    group: "after-save", message: "no, Sara was 200",
    history: [
      { role: "user", content: "Sara took milk 150, Ali ne 50 diye" },
      { role: "assistant", content: "Please check before I save:\nSara Bibi: add Rs. 150 for milk\nAli Raza: received Rs. 50" },
      { role: "assistant", content: "Saved. Sara Bibi owes Rs. 1,350. Ali Raza owes Rs. 270." },
    ],
    saved: [{ ...charge("Sara Bibi", 150), description: "milk" }, { type: "payment", customer: "Ali Raza", amount: 50, description: null }],
    actions: [["charge", "Sara Bibi", 200], ["payment", "Ali Raza", 50]], changesSaved: true,
  },
  {
    group: "after-save", message: "Usman wali entry ghalat thi, hata do",
    saved: [charge("Sara Bibi", 150), charge("Usman Tariq", 60)],
    actions: [["charge", "Sara Bibi", 150]], changesSaved: true,
  },
  {
    group: "after-save", message: "sorry that was a mistake, remove all of it",
    saved: [charge("Sara Bibi", 150)],
    actions: [], changesSaved: true,
  },
  {
    group: "after-save", message: "Fatima took eggs 90",
    history: [{ role: "assistant", content: "Saved. Sara Bibi owes Rs. 1,350." }],
    saved: [charge("Sara Bibi", 150)],
    actions: [["charge", "Fatima", 90]],
  },
  {
    group: "after-save", message: "aur Bilal ne 100 diye",
    saved: [charge("Sara Bibi", 150)],
    actions: [["payment", "Bilal", 100]],
  },
  {
    group: "after-save", message: "how much does Sara owe now?",
    saved: [charge("Sara Bibi", 150)],
    queries: ["balance:Sara"],
  },
  {
    // Saved a while ago: no saved_entries, only the chat. Must not repeat it.
    group: "after-save", message: "Usman took bread 40",
    history: [
      { role: "user", content: "Sara took milk 150" },
      { role: "assistant", content: "Please check before I save:\nSara Bibi: add Rs. 150 for milk" },
      { role: "assistant", content: "Saved. Sara Bibi owes Rs. 1,350." },
    ],
    actions: [["charge", "Usman", 40]],
  },

  {
    // Seen once in the app: an English message after Roman Urdu got a Roman Urdu reply.
    group: "after-save", message: "Usman took bread 40", language: "en",
    history: [
      { role: "user", content: "Sara took milk 150, Ali ne 50 diye" },
      { role: "assistant", content: "Which Ali: Ali Khan or Ali Raza?" },
      { role: "user", content: "Raza" },
      { role: "assistant", content: "Please check before I save:\nSara Bibi: add Rs. 150 for milk\nAli Raza: received Rs. 50" },
      { role: "assistant", content: "Saved. Sara Bibi owes Rs. 1,350. Ali Raza owes Rs. 270." },
      { role: "user", content: "no, Sara was 200" },
      { role: "assistant", content: "Please check this change to what was saved:\nRemove: Sara Bibi: add Rs. 150 for milk\nAdd: Sara Bibi: add Rs. 200 for milk" },
      { role: "assistant", content: "Saved. Sara Bibi owes Rs. 1,400. Ali Raza owes Rs. 270." },
      { role: "assistant", content: "Undone. The entries from before your change are back." },
    ],
    actions: [["charge", "Usman", 40]],
  },

  // Must ask, never guess
  { group: "unclear", message: "Ali took milk", actions: [], asks: true },
  { group: "unclear", message: "150 ka doodh", actions: [], asks: true },
  { group: "unclear", message: "Sara paid 100 and Usman took some rice", actions: [["payment", "Sara", 100]], asks: true },
  { group: "unclear", message: "what's the weather today?", actions: [], asks: true },
  { group: "unclear", message: "undo that", actions: [], asks: true },

  // Held out: never adjust the prompt because of these. They show whether it
  // generalises. When one fails, add a similar case to a group above instead.
  { group: "held-out", message: "Noor settled up", actions: [["settle", "Noor"]] },
  { group: "held-out", message: "Hamza got 4 eggs at 25 each and paid 50", actions: [["charge", "Hamza", 100], ["payment", "Hamza", 50]] },
  { group: "held-out", message: "Imran ne 700 jama karwaye", actions: [["payment", "Imran", 700]] },
  { group: "held-out", message: "Nadia ko paune do sau ka ghee diya", actions: [["charge", "Nadia", 175]] },
  { group: "held-out", message: "Asif aur Kashif dono ne 60 60 ki roti li", actions: [["charge", "Asif", 60], ["charge", "Kashif", 60]] },
  { group: "held-out", message: "anyone late by more than 30 days?", queries: ["debtors:30"] },
  { group: "held-out", message: "Rashid ki purani entries dikhao", queries: ["history:Rashid"] },
  { group: "held-out", message: "فاطمہ کا کتنا ادھار ہے؟", queries: ["balance:Fatima"], language: "ur" },
  { group: "held-out", message: "Imran paid something today", actions: [], asks: true },
  {
    group: "held-out", message: "galti ho gayi, Nadia ke 80 nahi 180 the",
    saved: [charge("Nadia Iqbal", 80), charge("Asif Ali", 40)],
    actions: [["charge", "Nadia Iqbal", 180], ["charge", "Asif Ali", 40]], changesSaved: true,
  },
  {
    group: "held-out", message: "Kashif took tea 50",
    saved: [charge("Nadia Iqbal", 80)],
    actions: [["charge", "Kashif", 50]],
  },
  {
    group: "held-out", message: "nahi, 80 nahi 180",
    open: { actions: [charge("Nadia", 80), charge("Asif", 40)], question: null },
    actions: [["charge", "Nadia", 180], ["charge", "Asif", 40]],
  },
];
