import type { Locale } from '@repo/shared';
import { BUSINESS } from '../lib/venue';

/*
 * The privacy policy, as data: what the site stores and sends, said in the
 * three languages the site speaks. The Polish text is the binding one.
 *
 * It describes the code, so it changes with the code: a new field on a form,
 * a new cookie, a new outside service or a retention rule belongs here in
 * the same commit — and POLICY_DATE moves with it.
 */

/** The day this version took effect. */
export const POLICY_DATE = '2026-12-10';

export interface PolicyFact {
  term: string;
  text: string;
}

/** One situation or one cookie, as a small card of term–text pairs. */
export interface PolicyCard {
  title: string;
  facts: PolicyFact[];
}

export type PolicyBlock =
  | { kind: 'text'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'cards'; cards: PolicyCard[] }
  /** The controller's e-mail and phone, as links */
  | { kind: 'contact' };

export interface PolicySection {
  title: string;
  blocks: PolicyBlock[];
}

export interface PrivacyPolicy {
  /** "Polish is the binding version", on the translations only */
  note: string | null;
  sections: PolicySection[];
}

const text = (value: string): PolicyBlock => ({ kind: 'text', text: value });
const list = (...items: string[]): PolicyBlock => ({ kind: 'list', items });
/** A card whose three facts go under the same three terms as its neighbours. */
const cardsWith =
  (terms: readonly [string, string, string]) =>
  (title: string, ...facts: [string, string, string]): PolicyCard => ({
    title,
    facts: facts.map((fact, index) => ({ term: terms[index]!, text: fact }))
  });

const CONTROLLER = `${BUSINESS.legalName}, NIP ${BUSINESS.nip}, ${BUSINESS.address}`;

const plData = cardsWith(['Dane', 'Cel', 'Podstawa']);
const plCookie = cardsWith(['Kiedy', 'Po co', 'Jak długo']);

const pl: PrivacyPolicy = {
  note: null,
  sections: [
    {
      title: '1. Kto jest administratorem danych',
      blocks: [
        text(
          `Administratorem danych osobowych przetwarzanych w serwisie billiard-piramida.pl jest ${CONTROLLER} — prowadzący klub bilardowy Piramida (dalej: „Klub”).`
        ),
        text(
          `W sprawach dotyczących danych osobowych można kontaktować się z ${BUSINESS.contactPerson.pl}: e-mailem, telefonicznie, listownie lub osobiście w Klubie.`
        ),
        { kind: 'contact' },
        text('Klub nie wyznaczył inspektora ochrony danych.')
      ]
    },
    {
      title: '2. Jakie dane zbieramy i po co',
      blocks: [
        {
          kind: 'cards',
          cards: [
            plData(
              'Rezerwacja stołu lub tarczy',
              'imię, numer telefonu, termin i miejsce, zamówione jedzenie i napoje, liczba zgłoszonych kart sportowych',
              'przyjęcie i obsługa rezerwacji, kontakt w jej sprawie',
              'art. 6 ust. 1 lit. b RODO (umowa lub działania przed jej zawarciem)'
            ),
            plData(
              'Konto w serwisie (nieobowiązkowe)',
              'numer telefonu, imię, hasło (przechowujemy wyłącznie jego skrót), opcjonalnie rodzaj i numer karty sportowej',
              'logowanie, uzupełnianie danych przy rezerwacji, dostęp do własnych rezerwacji z każdego urządzenia',
              'art. 6 ust. 1 lit. b RODO'
            ),
            plData(
              'Zapis na turniej',
              'imię, numer telefonu',
              'lista uczestników, kontakt w sprawie turnieju',
              'art. 6 ust. 1 lit. b RODO'
            ),
            plData(
              'Rezerwacja przyjęta w Klubie lub przez telefon',
              'jak przy rezerwacji online; imię i numer telefonu nie są wymagane',
              'obsługa rezerwacji złożonej osobiście lub telefonicznie',
              'art. 6 ust. 1 lit. b RODO'
            ),
            plData(
              'Nieodebrana rezerwacja',
              'numer telefonu, powód wpisu (niestawienie się lub decyzja obsługi), notatka obsługi',
              'ochrona przed blokowaniem stołów: numer z tej listy nie zarezerwuje online, tylko telefonicznie lub w Klubie',
              'art. 6 ust. 1 lit. f RODO (uzasadniony interes Klubu)'
            ),
            plData(
              'Każde odwiedziny serwisu',
              'adres IP, czas, adres otwieranej strony, dane techniczne przeglądarki',
              'bezpieczeństwo, ochrona przed nadużyciami i botami, diagnozowanie błędów, zbiorcza statystyka odwiedzin (bez plików cookie i bez identyfikowania osób)',
              'art. 6 ust. 1 lit. f RODO'
            )
          ]
        },
        text(
          'Podanie danych jest dobrowolne, ale bez imienia i numeru telefonu nie przyjmiemy rezerwacji online ani zapisu na turniej. Rezerwować można bez konta.'
        ),
        text(
          'Nie zbieramy danych do celów marketingowych, nie wysyłamy newsletterów ani wiadomości reklamowych. Płatności odbywają się w Klubie — serwis nie przetwarza danych kart płatniczych.'
        ),
        text(
          'Karty sportowe (np. MultiSport, Medicover Sport, FitProfit) sprawdza obsługa w Klubie; serwis nie przekazuje ich numerów wystawcom kart.'
        )
      ]
    },
    {
      title: '3. Jak długo przechowujemy dane',
      blocks: [
        list(
          'Konto — do jego usunięcia. Konto można usunąć samodzielnie w profilu („Usuń konto”): usuwamy wtedy dane logowania, skrót hasła i zapisaną kartę. Rezerwacje i zapisy na turnieje pozostają jak u gościa bez konta.',
          'Rezerwacje i zapisy na turnieje — przez czas potrzebny do obsługi Klubu, rozliczeń i ochrony przed roszczeniami. Nie usuwamy ich automatycznie; usuniemy je wcześniej na Twoje żądanie, jeśli żaden przepis nie wymaga ich zachowania.',
          'Lista nieodebranych rezerwacji — do usunięcia wpisu przez obsługę albo na Twoje uzasadnione żądanie.',
          'Dzienniki serwera — rotacyjnie, do wyczerpania limitu miejsca (zwykle kilka tygodni).',
          'Kopie zapasowe bazy danych — przechowujemy na serwerze; dane usunięte z serwisu mogą w nich pozostawać do czasu usunięcia kopii.'
        )
      ]
    },
    {
      title: '4. Pliki cookie i pamięć przeglądarki',
      blocks: [
        text(
          'Serwis używa wyłącznie plików niezbędnych do działania. Nie stosujemy plików reklamowych ani śledzących, dlatego nie pytamy o zgodę na cookie.'
        ),
        {
          kind: 'cards',
          cards: [
            plCookie(
              'token',
              'po zalogowaniu',
              'utrzymuje sesję; niedostępny dla skryptów',
              '30 dni'
            ),
            plCookie(
              'piramida.auth',
              'po zalogowaniu',
              'informuje stronę, że sesja istnieje; nie zawiera danych',
              '30 dni'
            ),
            plCookie(
              'piramida.lang',
              'po ręcznym wyborze języka',
              'zapamiętuje wybrany język',
              'do 400 dni'
            ),
            plCookie(
              'piramida.bookings (pamięć lokalna przeglądarki)',
              'po złożeniu rezerwacji',
              'do 20 ostatnich rezerwacji z tego urządzenia wraz z kodem dostępu, aby można je było zmienić lub anulować bez konta',
              'do wyczyszczenia danych przeglądarki'
            ),
            plCookie(
              'Pliki Cloudflare',
              'przy weryfikacji, czy formularz wysyła człowiek',
              'ochrona formularzy przed botami',
              'krótkotrwale, na czas weryfikacji'
            )
          ]
        },
        text(
          'Mapa Google na stronie kontaktowej ładuje się dopiero po kliknięciu. Od tej chwili Google otrzymuje adres IP i może zapisać własne pliki cookie zgodnie ze swoją polityką prywatności.'
        )
      ]
    },
    {
      title: '5. Automatyczna odmowa rezerwacji',
      blocks: [
        text(
          'Jeśli numer telefonu znajduje się na liście nieodebranych rezerwacji, serwis automatycznie odmawia rezerwacji online. Rezerwację nadal można złożyć telefonicznie lub w Klubie, a wpis można wyjaśnić z obsługą, która może go usunąć. Nie prowadzimy profilowania.'
        )
      ]
    },
    {
      title: '6. Komu przekazujemy dane',
      blocks: [
        text(
          'Dane widzi wyłącznie obsługa Klubu. Korzystamy z usługodawców, którzy przetwarzają dane na nasze zlecenie:'
        ),
        list(
          'Hetzner Online GmbH (Niemcy) — serwer w Niemczech, na którym działa serwis i baza danych;',
          'Cloudflare, Inc. (USA) — pośredniczy w ruchu do serwisu, chroni przed atakami i botami oraz dostarcza zbiorczą statystykę odwiedzin. Dane mogą być przekazywane do USA na podstawie Ram Ochrony Danych UE–USA (Data Privacy Framework) oraz standardowych klauzul umownych;',
          'Google Ireland Ltd. — wyłącznie po kliknięciu mapy (zob. pkt 4).'
        ),
        text(
          'Nie sprzedajemy danych i nie udostępniamy ich innym podmiotom, chyba że wymaga tego przepis prawa.'
        )
      ]
    },
    {
      title: '7. Twoje prawa',
      blocks: [
        text('Masz prawo do:'),
        list(
          'dostępu do swoich danych i otrzymania ich kopii,',
          'sprostowania danych,',
          'usunięcia danych,',
          'ograniczenia przetwarzania,',
          'przenoszenia danych podanych przy rezerwacji lub w koncie,',
          'sprzeciwu wobec przetwarzania opartego na uzasadnionym interesie Klubu (lista nieodebranych rezerwacji, dzienniki, statystyka).'
        ),
        text(
          'Aby skorzystać z tych praw, napisz lub zadzwoń pod dane z pkt 1. Odpowiemy najpóźniej w ciągu miesiąca. Możemy poprosić o potwierdzenie, że numer telefonu należy do Ciebie.'
        ),
        text(
          'Masz też prawo wnieść skargę do Prezesa Urzędu Ochrony Danych Osobowych (ul. Stawki 2, 00-193 Warszawa, uodo.gov.pl).'
        )
      ]
    },
    {
      title: '8. Bezpieczeństwo',
      blocks: [
        text(
          'Połączenie z serwisem jest szyfrowane. Hasła przechowujemy wyłącznie w postaci skrótu, którego nie da się odczytać. Kod dostępu do rezerwacji zna tylko urządzenie, z którego ją złożono; w bazie przechowujemy jedynie jego skrót. Dostęp do panelu obsługi mają wyłącznie upoważnione osoby.'
        )
      ]
    },
    {
      title: '9. Zmiany polityki',
      blocks: [
        text('O istotnych zmianach poinformujemy na tej stronie, podając datę nowej wersji.')
      ]
    }
  ]
};

const enData = cardsWith(['Data', 'Purpose', 'Legal basis']);
const enCookie = cardsWith(['When', 'What for', 'How long']);

const en: PrivacyPolicy = {
  note: 'This is a translation. The Polish version is the binding one.',
  sections: [
    {
      title: '1. Who is responsible for your data',
      blocks: [
        text(
          `The controller of personal data processed on billiard-piramida.pl is ${CONTROLLER} — the operator of the Piramida billiard club (“the Club”).`
        ),
        text(
          `For anything about your personal data, contact ${BUSINESS.contactPerson.en}: by e-mail, by phone, by post or in person at the Club.`
        ),
        { kind: 'contact' },
        text('The Club has not appointed a data protection officer.')
      ]
    },
    {
      title: '2. What we collect and why',
      blocks: [
        {
          kind: 'cards',
          cards: [
            enData(
              'Booking a table or a dartboard',
              'name, phone number, date, time and spot, food and drinks ordered, number of sport cards declared',
              'taking and handling the booking, contacting you about it',
              'Art. 6(1)(b) GDPR (a contract, or steps before entering one)'
            ),
            enData(
              'An account on the site (optional)',
              'phone number, name, password (we store only its hash), optionally the type and number of a sport card',
              'signing in, filling in your details when you book, reaching your bookings from any device',
              'Art. 6(1)(b) GDPR'
            ),
            enData(
              'Signing up for a tournament',
              'name, phone number',
              'the list of players, contacting you about the tournament',
              'Art. 6(1)(b) GDPR'
            ),
            enData(
              'A booking taken at the Club or by phone',
              'as for an online booking; a name and phone number are not required',
              'handling a booking made in person or by phone',
              'Art. 6(1)(b) GDPR'
            ),
            enData(
              'A booking nobody came to',
              'phone number, the reason for the entry (a no-show or a decision of the staff), a staff note',
              'keeping tables from being blocked: a number on this list cannot book online, only by phone or at the Club',
              'Art. 6(1)(f) GDPR (the Club’s legitimate interest)'
            ),
            enData(
              'Every visit to the site',
              'IP address, time, the address of the page opened, technical details of the browser',
              'security, protection against abuse and bots, finding errors, aggregate visit statistics (no cookies, nobody identified)',
              'Art. 6(1)(f) GDPR'
            )
          ]
        },
        text(
          'Giving your data is voluntary, but without a name and a phone number we cannot take an online booking or a tournament sign-up. You can book without an account.'
        ),
        text(
          'We do not collect data for marketing and send no newsletters or advertising. Payment is made at the Club — the site does not process payment card data.'
        ),
        text(
          'Sport cards (such as MultiSport, Medicover Sport, FitProfit) are checked by the staff at the Club; the site does not pass their numbers to the card issuers.'
        )
      ]
    },
    {
      title: '3. How long we keep data',
      blocks: [
        list(
          'An account — until it is deleted. You can delete it yourself in your profile (“Delete account”): the sign-in, the password hash and the saved card are removed. Bookings and tournament sign-ups stay, as for a guest without an account.',
          'Bookings and tournament sign-ups — for as long as running the Club, its accounts and the defence against claims require. We do not delete them automatically; we delete them earlier at your request unless the law requires us to keep them.',
          'The list of bookings nobody came to — until the staff remove the entry, or at your justified request.',
          'Server logs — rotated, until their space limit is used up (usually a few weeks).',
          'Database backups — kept on the server; data deleted from the site may remain in them until the backup is removed.'
        )
      ]
    },
    {
      title: '4. Cookies and browser storage',
      blocks: [
        text(
          'The site uses only what it needs to work. There are no advertising or tracking cookies, which is why we do not ask for cookie consent.'
        ),
        {
          kind: 'cards',
          cards: [
            enCookie(
              'token',
              'after you sign in',
              'keeps you signed in; scripts cannot read it',
              '30 days'
            ),
            enCookie(
              'piramida.auth',
              'after you sign in',
              'tells the page a session exists; holds no data',
              '30 days'
            ),
            enCookie(
              'piramida.lang',
              'after you pick a language by hand',
              'remembers the language you picked',
              'up to 400 days'
            ),
            enCookie(
              'piramida.bookings (the browser’s local storage)',
              'after you make a booking',
              'up to 20 recent bookings made on this device, with their access codes, so you can change or cancel them without an account',
              'until you clear the browser’s data'
            ),
            enCookie(
              'Cloudflare cookies',
              'while a form checks that a person is sending it',
              'protecting forms from bots',
              'briefly, for the check'
            )
          ]
        },
        text(
          'The Google map on the contacts page loads only after you tap it. From then on Google receives your IP address and may set its own cookies under its privacy policy.'
        )
      ]
    },
    {
      title: '5. Automatic refusal of a booking',
      blocks: [
        text(
          'If a phone number is on the list of bookings nobody came to, the site refuses an online booking automatically. You can still book by phone or at the Club, and you can clear the entry up with the staff, who can remove it. We do no profiling.'
        )
      ]
    },
    {
      title: '6. Who receives the data',
      blocks: [
        text(
          'Only the Club’s staff see your data. We use providers who process data on our behalf:'
        ),
        list(
          'Hetzner Online GmbH (Germany) — the server in Germany that runs the site and its database;',
          'Cloudflare, Inc. (USA) — carries traffic to the site, protects it from attacks and bots, and supplies aggregate visit statistics. Data may be transferred to the USA under the EU–US Data Privacy Framework and standard contractual clauses;',
          'Google Ireland Ltd. — only after you tap the map (see section 4).'
        ),
        text('We do not sell data or share it with anyone else unless the law requires it.')
      ]
    },
    {
      title: '7. Your rights',
      blocks: [
        text('You have the right to:'),
        list(
          'access your data and receive a copy,',
          'have it corrected,',
          'have it deleted,',
          'restrict its processing,',
          'receive the data you gave when booking or in your account in a portable form,',
          'object to processing based on the Club’s legitimate interest (the list of bookings nobody came to, logs, statistics).'
        ),
        text(
          'To use these rights, write or call using the details in section 1. We answer within a month at the latest. We may ask you to confirm that the phone number is yours.'
        ),
        text(
          'You also have the right to lodge a complaint with the President of the Personal Data Protection Office in Poland (Prezes UODO, ul. Stawki 2, 00-193 Warszawa, uodo.gov.pl).'
        )
      ]
    },
    {
      title: '8. Security',
      blocks: [
        text(
          'The connection to the site is encrypted. Passwords are stored only as a hash that cannot be read back. A booking’s access code is known only to the device it was made on; the database holds only its hash. Only authorised people can open the staff panel.'
        )
      ]
    },
    {
      title: '9. Changes to this policy',
      blocks: [
        text('We announce significant changes on this page, with the date of the new version.')
      ]
    }
  ]
};

const ukData = cardsWith(['Дані', 'Мета', 'Підстава']);
const ukCookie = cardsWith(['Коли', 'Навіщо', 'Як довго']);

const uk: PrivacyPolicy = {
  note: 'Це переклад. Обовʼязковою є польська версія.',
  sections: [
    {
      title: '1. Хто відповідає за ваші дані',
      blocks: [
        text(
          `Адміністратором персональних даних, які обробляються на сайті billiard-piramida.pl, є ${CONTROLLER} — власник більярдного клубу Piramida (далі — «Клуб»).`
        ),
        text(
          `З питань щодо персональних даних звертайтеся до ${BUSINESS.contactPerson.uk}: електронною поштою, телефоном, листом або особисто в Клубі.`
        ),
        { kind: 'contact' },
        text('Клуб не призначав інспектора із захисту даних.')
      ]
    },
    {
      title: '2. Які дані ми збираємо і навіщо',
      blocks: [
        {
          kind: 'cards',
          cards: [
            ukData(
              'Бронювання стола або мішені',
              'імʼя, номер телефону, дата, час і місце, замовлені їжа та напої, кількість заявлених спортивних карток',
              'прийняти й обслужити бронювання, звʼязатися щодо нього',
              'ст. 6(1)(b) GDPR (договір або дії перед його укладенням)'
            ),
            ukData(
              'Акаунт на сайті (необовʼязковий)',
              'номер телефону, імʼя, пароль (зберігаємо лише його хеш), за бажанням — тип і номер спортивної картки',
              'вхід, автозаповнення даних під час бронювання, доступ до своїх бронювань з будь-якого пристрою',
              'ст. 6(1)(b) GDPR'
            ),
            ukData(
              'Запис на турнір',
              'імʼя, номер телефону',
              'список учасників, звʼязок щодо турніру',
              'ст. 6(1)(b) GDPR'
            ),
            ukData(
              'Бронювання, прийняте в Клубі або телефоном',
              'як для онлайн-бронювання; імʼя та номер телефону не обовʼязкові',
              'обслуговування бронювання, зробленого особисто або телефоном',
              'ст. 6(1)(b) GDPR'
            ),
            ukData(
              'Бронювання, на яке не прийшли',
              'номер телефону, причина запису (неявка або рішення персоналу), нотатка персоналу',
              'щоб столи не блокувалися даремно: номер із цього списку не може бронювати онлайн — лише телефоном або в Клубі',
              'ст. 6(1)(f) GDPR (законний інтерес Клубу)'
            ),
            ukData(
              'Кожне відвідування сайту',
              'IP-адреса, час, адреса відкритої сторінки, технічні дані браузера',
              'безпека, захист від зловживань і ботів, пошук помилок, зведена статистика відвідувань (без cookie і без ідентифікації осіб)',
              'ст. 6(1)(f) GDPR'
            )
          ]
        },
        text(
          'Надавати дані не обовʼязково, але без імені та номера телефону ми не приймемо онлайн-бронювання чи запис на турнір. Бронювати можна й без акаунта.'
        ),
        text(
          'Ми не збираємо дані для маркетингу, не надсилаємо розсилок і реклами. Оплата відбувається в Клубі — сайт не обробляє дані платіжних карток.'
        ),
        text(
          'Спортивні картки (наприклад, MultiSport, Medicover Sport, FitProfit) перевіряє персонал у Клубі; сайт не передає їхні номери емітентам карток.'
        )
      ]
    },
    {
      title: '3. Як довго ми зберігаємо дані',
      blocks: [
        list(
          'Акаунт — доки його не видалено. Видалити акаунт можна самостійно в профілі («Видалити акаунт»): ми видаляємо дані для входу, хеш пароля і збережену картку. Бронювання та записи на турніри залишаються, як у гостя без акаунта.',
          'Бронювання та записи на турніри — стільки, скільки потрібно для роботи Клубу, розрахунків і захисту від претензій. Автоматично ми їх не видаляємо; видалимо раніше на ваше прохання, якщо закон не вимагає їх зберігати.',
          'Список бронювань, на які не прийшли, — доки персонал не видалить запис, або на ваше обґрунтоване прохання.',
          'Журнали сервера — за принципом ротації, доки не вичерпано ліміт місця (зазвичай кілька тижнів).',
          'Резервні копії бази даних — зберігаються на сервері; дані, видалені із сайту, можуть залишатися в них до видалення копії.'
        )
      ]
    },
    {
      title: '4. Файли cookie і памʼять браузера',
      blocks: [
        text(
          'Сайт використовує лише те, що потрібно для його роботи. Рекламних і відстежувальних файлів немає, тому ми не просимо згоди на cookie.'
        ),
        {
          kind: 'cards',
          cards: [
            ukCookie(
              'token',
              'після входу',
              'підтримує сеанс; недоступний для скриптів',
              '30 днів'
            ),
            ukCookie(
              'piramida.auth',
              'після входу',
              'повідомляє сторінці, що сеанс існує; не містить даних',
              '30 днів'
            ),
            ukCookie(
              'piramida.lang',
              'після того, як ви вручну обрали мову',
              'запамʼятовує обрану мову',
              'до 400 днів'
            ),
            ukCookie(
              'piramida.bookings (локальне сховище браузера)',
              'після бронювання',
              'до 20 останніх бронювань із цього пристрою разом із кодом доступу, щоб їх можна було змінити чи скасувати без акаунта',
              'доки ви не очистите дані браузера'
            ),
            ukCookie(
              'Файли Cloudflare',
              'під час перевірки, що форму надсилає людина',
              'захист форм від ботів',
              'короткочасно, на час перевірки'
            )
          ]
        },
        text(
          'Карта Google на сторінці контактів завантажується лише після натискання. Відтоді Google отримує вашу IP-адресу і може зберігати власні cookie згідно зі своєю політикою конфіденційності.'
        )
      ]
    },
    {
      title: '5. Автоматична відмова в бронюванні',
      blocks: [
        text(
          'Якщо номер телефону є у списку бронювань, на які не прийшли, сайт автоматично відмовляє в онлайн-бронюванні. Забронювати все одно можна телефоном або в Клубі, а запис можна зʼясувати з персоналом, який може його видалити. Профілювання ми не здійснюємо.'
        )
      ]
    },
    {
      title: '6. Кому ми передаємо дані',
      blocks: [
        text(
          'Ваші дані бачить лише персонал Клубу. Ми користуємося послугами компаній, які обробляють дані за нашим дорученням:'
        ),
        list(
          'Hetzner Online GmbH (Німеччина) — сервер у Німеччині, на якому працюють сайт і база даних;',
          'Cloudflare, Inc. (США) — передає трафік до сайту, захищає від атак і ботів та надає зведену статистику відвідувань. Дані можуть передаватися до США на підставі Рамкової угоди ЄС–США про захист даних (Data Privacy Framework) і стандартних договірних положень;',
          'Google Ireland Ltd. — лише після натискання на карту (див. п. 4).'
        ),
        text('Ми не продаємо дані й не передаємо їх нікому іншому, якщо цього не вимагає закон.')
      ]
    },
    {
      title: '7. Ваші права',
      blocks: [
        text('Ви маєте право:'),
        list(
          'отримати доступ до своїх даних та їх копію,',
          'виправити дані,',
          'видалити дані,',
          'обмежити обробку,',
          'отримати дані, надані під час бронювання чи в акаунті, у форматі для перенесення,',
          'заперечити проти обробки на підставі законного інтересу Клубу (список бронювань, на які не прийшли, журнали, статистика).'
        ),
        text(
          'Щоб скористатися цими правами, напишіть або зателефонуйте за контактами з п. 1. Ми відповімо щонайпізніше протягом місяця. Можемо попросити підтвердити, що номер телефону належить вам.'
        ),
        text(
          'Ви також маєте право подати скаргу до Голови Управління із захисту персональних даних Польщі (Prezes UODO, ul. Stawki 2, 00-193 Warszawa, uodo.gov.pl).'
        )
      ]
    },
    {
      title: '8. Безпека',
      blocks: [
        text(
          'Зʼєднання із сайтом зашифроване. Паролі зберігаються лише у вигляді хешу, який неможливо прочитати. Код доступу до бронювання знає лише пристрій, з якого його зроблено; у базі зберігається тільки його хеш. Доступ до панелі персоналу мають лише уповноважені особи.'
        )
      ]
    },
    {
      title: '9. Зміни політики',
      blocks: [text('Про суттєві зміни ми повідомимо на цій сторінці із датою нової версії.')]
    }
  ]
};

const POLICIES: Record<Locale, PrivacyPolicy> = { pl, uk, en };

export function privacyPolicy(locale: Locale): PrivacyPolicy {
  return POLICIES[locale];
}
