import hashlib
import html
import json
import math
import os
import random
import re
import sys
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from difflib import SequenceMatcher

import geonamescache
import requests


# ============================================================
# CT ATLAS INTELLIGENCE MAP
# GEMINI AI-FIRST GEOLOCATION V5.3 — SOURCE-FIDELITY + NEW EVENTS ONLY
#
# Principle:
#   - Gemini decides the event location for EVERY event.
#   - No city/country is ever selected merely because a word happens
#     to match a geographic name (e.g. Worth, Mobile, Reading, Police).
#   - GeoNames is used AFTER the AI decision only to validate/resolve
#     the chosen place into coordinates.
#
# Cost control:
#   - Events are sent to Gemini in batches.
#   - Each event is cached using a content fingerprint.
#   - Daily runs only call the API for new/changed events.
#   - A backfill rebuild naturally calls AI for the whole database.
#
# Environment variables:
#   GEMINI_API_KEY      required
#   GEMINI_GEO_MODEL    optional, default: gemini-3.5-flash-lite
#   GEMINI_GEO_FALLBACK_MODEL optional, used on a temporary failure; default: none
#   GEMINI_RESCUE_MODELS optional, comma-separated, tried in turn;
#                        default: gemini-3.8-flash
#   GEMINI_RESCUE_BILLING_VERIFIED optional; default false (rescue is paused
#                                  until Google AI Studio tier/rate limits and
#                                  the project's billing state are checked)
#   AI_GEO_BATCH_SIZE   optional, default: 20
#   AI_GEO_FORCE        optional, "1"/"true" to refresh every event
#   AI_GEO_PRESERVE_IDS_FILE optional JSON list of protected existing event IDs
#   AI_GEO_MAX_CALLS_PER_RUN optional, default: 12 Gemini requests per run
# ============================================================


INPUT_FILE = "events.json"
OUTPUT_FILE = "events.json"

GEMINI_INTERACTIONS_URL = (
    "https://generativelanguage.googleapis.com/v1beta/interactions"
)

GEMINI_MODEL = os.getenv(
    "GEMINI_GEO_MODEL",
    "gemini-3.5-flash-lite",
)

# Gemini 3.7 Flash is deprecated (redirects to 3.8). Gemini 3.5 Flash is
# also deprecated (redirects to 3.6, reserved for interactive features).
# Use only 3.8 as a potential rescue model. Google's free-tier availability
# does not prove THIS project's billing status or per-project rate limits.
# Fail closed until the operator has verified those settings in AI Studio.
GEMINI_RESCUE_MODELS = [
    model.strip()
    for model in os.getenv(
        "GEMINI_RESCUE_MODELS",
        "gemini-3.8-flash",
    ).split(",")
    if model.strip()
]

# No optional/billable model request until the specific Google AI Studio
# project has been verified. Primary Flash-Lite geolocation remains unchanged.
GEMINI_RESCUE_BILLING_VERIFIED = os.getenv(
    "GEMINI_RESCUE_BILLING_VERIFIED", "false"
).strip().lower() in {"true", "1", "yes"}
GEMINI_RESCUE_MODEL = GEMINI_RESCUE_MODELS[0] if GEMINI_RESCUE_MODELS else None

# The primary's first 5xx or timeout moves the batch to this model, and the
# run stays on it while it answers. The article selection detours one request
# at a time instead; here each further try of a failing primary would count
# toward the failed-request cap. A batch this model leaves unanswered sends the
# next one back to the primary. Off when no model is set. Its requests count
# against AI_GEO_MAX_CALLS_PER_RUN, so a run can never send more than that in
# total.
GEMINI_FALLBACK_MODEL = os.getenv(
    "GEMINI_GEO_FALLBACK_MODEL", ""
).strip()

# New cache version: every event must be geolocated by the current AI engine.
AI_GEO_VERSION = "gemini-ai-first-v5.3-source-faithful"
BATCH_SIZE = max(
    1,
    min(
        30,
        int(
            os.getenv(
                "AI_GEO_BATCH_SIZE",
                "20",
            )
        ),
    ),
)

FORCE_AI = (
    os.getenv(
        "AI_GEO_FORCE",
        "",
    )
    .strip()
    .lower()
    in {
        "1",
        "true",
        "yes",
        "y",
    }
)

# The most requests one call may send. Per-minute 429 waits may use all of
# them; a 5xx or a timeout stops at MODEL_ATTEMPTS.
REQUEST_ATTEMPTS = 5
# A 5xx or a timeout gets each model at most two requests for a batch. With a
# fallback, the primary's first one moves the batch to it at once: 503 retries
# on the primary took up to nine of a run's twelve requests (9-27 Nov 2026).
MODEL_ATTEMPTS = 2
REQUEST_TIMEOUT = 240
REQUEST_PAUSE_SECONDS = 10.0

# Normal runs need 2-7 requests. The cap keeps a forced refresh or a mass
# reset from spending the Flash-Lite day shared with selection, Reports and
# Deep Search: the rest waits for later runs, through the quota checkpoint.
MAX_CALLS_PER_RUN = max(
    0,
    int(
        os.getenv(
            "AI_GEO_MAX_CALLS_PER_RUN",
            "12",
        )
    ),
)
GEMINI_REQUESTS_SENT = 0

# Failed requests (5xx answers and timeouts) have a cap of their own: with
# both models down, the run stops after five instead of waiting through all
# twelve. They still count toward MAX_CALLS_PER_RUN as well, as Google may
# charge them.
MAX_FAILED_REQUESTS_PER_RUN = 5
GEMINI_FAILED_REQUESTS = 0

# Set when the fallback's quota answers 429 (per day at once, or per minute
# through all its retries). The fallback is not used again in this run and
# the primary carries on alone, as with no fallback set.
GEMINI_FALLBACK_SPENT = False

try:
    sys.stdout.reconfigure(
        line_buffering=True,
        write_through=True,
    )
    sys.stderr.reconfigure(
        line_buffering=True,
        write_through=True,
    )
except Exception:
    pass


# ============================================================
# GEONAMES
# ============================================================

gc = geonamescache.GeonamesCache(
    min_city_population=1000
)

CITIES = gc.get_cities()
COUNTRIES = gc.get_countries()

COUNTRY_BY_CODE = {}
COUNTRY_BY_NAME = {}

for country in COUNTRIES.values():
    code = (
        country.get("iso")
        or ""
    ).upper()

    if code:
        COUNTRY_BY_CODE[code] = country

    name = (
        country.get("name")
        or ""
    ).strip()

    if name:
        COUNTRY_BY_NAME[
            name.casefold()
        ] = country


COUNTRY_NAME_ALIASES = {
    "usa": "US",
    "u.s.": "US",
    "u.s.a.": "US",
    "united states of america": "US",
    "america": "US",

    "uk": "GB",
    "u.k.": "GB",
    "britain": "GB",
    "great britain": "GB",

    "russia": "RU",
    "iran": "IR",
    "syria": "SY",
    "south korea": "KR",
    "north korea": "KP",
    "laos": "LA",
    "moldova": "MD",
    "bolivia": "BO",
    "venezuela": "VE",
    "tanzania": "TZ",
    "brunei": "BN",

    "palestine": "PS",
    "palestinian territory": "PS",
    "palestinian territories": "PS",

    "ivory coast": "CI",
    "cote d'ivoire": "CI",
    "côte d’ivoire": "CI",

    "drc": "CD",
    "dr congo": "CD",
    "democratic republic of the congo": "CD",
    "congo-kinshasa": "CD",

    "congo-brazzaville": "CG",

    "uae": "AE",
    "u.a.e.": "AE",

    "czech republic": "CZ",
    "burma": "MM",
}


def normalize_name(value):
    # GeoNames supplies Arabic, Chinese and other native-script aliases too.
    # Stripping them to ASCII erased valid requested place names and prevented
    # the same country-locked resolver from finding their canonical entries.
    from daily_reliability import normal_name
    return normal_name(html.unescape(str(value or '')))


# Reviewed spellings GeoNames lacks for towns the model keeps naming (audit of
# 2026-11-04): each is that same-country GeoNames entry under another
# transliteration, never a nearby or larger place.
CITY_ALIAS_SUPPLEMENT = {
    "79415": ["Hodeidah"],            # Al Hudaydah, YE
    "172955": ["Al-Raqqah"],          # Ar Raqqah, SY
    "170794": ["Deir Ezzor"],         # Deir ez-Zor, SY
    "163750": ["Tel Abyad"],          # Tall Abyad, SY
    "165533": ["Rankous"],            # Rankus, SY
    "390188": ["Hawija"],             # Al Hawijah, IQ
    "1277085": ["Baramulla"],         # Baramula, IN
    "1258891": ["Rajouri"],           # Rajaori, IN
    "1167550": ["Qilla Saifullah"],   # Qila Saifullah, PK
    "294981": ["Givat Shmuel"],       # Giv'at Shmuel, IL
    "2469262": ["Manzel Bouzelfa"],   # Mennzel Bou Zelfa, TN
}

for geonameid, aliases in CITY_ALIAS_SUPPLEMENT.items():
    if geonameid in CITIES:
        known = CITIES[geonameid].get("alternatenames") or []
        if isinstance(known, str):
            known = known.split(",")
        CITIES[geonameid]["alternatenames"] = list(known) + aliases


CITY_INDEX = defaultdict(list)
# Every GeoNames place of a country, for checking AI coordinates against it.
COUNTRY_POINTS = defaultdict(list)

for city in CITIES.values():
    country_code = (
        city.get(
            "countrycode"
        )
        or
        ""
    ).upper()

    COUNTRY_POINTS[country_code].append(
        (
            float(city["latitude"]),
            float(city["longitude"]),
        )
    )

    names = set()

    primary_name = city.get(
        "name"
    )

    if primary_name:
        names.add(
            primary_name
        )

    alternate_names = city.get(
        "alternatenames"
    )

    if isinstance(
        alternate_names,
        str
    ):
        alternate_names = [
            name.strip()
            for name
            in alternate_names.split(",")
            if name.strip()
        ]

    if isinstance(
        alternate_names,
        list
    ):
        for alternate in alternate_names:
            if alternate:
                names.add(
                    str(
                        alternate
                    )
                )

    for name in names:
        key = normalize_name(
            name
        )

        if len(key) < 2:
            continue

        CITY_INDEX[
            key
        ].append(
            city
        )


for key in CITY_INDEX:
    CITY_INDEX[
        key
    ].sort(
        key=lambda city:
            city.get(
                "population",
                0
            )
            or
            0,
        reverse=True,
    )


# GeoNames admin1 codes, which geonamescache lists without names, of the two
# countries where most unresolved namesakes are (audit of 2026-11-05: Matamoros,
# Balboa, Villanueva, Aquila): a text naming the state settles them.
STATE_NAMES = {
    "MX": {
        "01": "Aguascalientes", "02": "Baja California", "03": "Baja California Sur",
        "04": "Campeche", "05": "Chiapas", "06": "Chihuahua", "07": "Coahuila",
        "08": "Colima", "10": "Durango", "11": "Guanajuato", "12": "Guerrero",
        "13": "Hidalgo", "14": "Jalisco", "16": "Michoacán", "17": "Morelos",
        "18": "Nayarit", "19": "Nuevo León", "20": "Oaxaca", "21": "Puebla",
        "22": "Querétaro", "23": "Quintana Roo", "24": "San Luis Potosí",
        "25": "Sinaloa", "26": "Sonora", "27": "Tabasco", "28": "Tamaulipas",
        "29": "Tlaxcala", "30": "Veracruz", "31": "Yucatán", "32": "Zacatecas",
    },
    "CO": {
        "01": "Amazonas", "02": "Antioquia", "03": "Arauca", "04": "Atlántico",
        "08": "Caquetá", "09": "Cauca", "10": "Cesar", "11": "Chocó", "12": "Córdoba",
        "14": "Guaviare", "15": "Guainía", "16": "Huila", "17": "La Guajira",
        "19": "Meta", "20": "Nariño", "21": "Norte de Santander", "22": "Putumayo",
        "23": "Quindío", "24": "Risaralda", "26": "Santander", "27": "Sucre",
        "28": "Tolima", "29": "Valle del Cauca", "30": "Vaupés", "31": "Vichada",
        "32": "Casanare", "33": "Cundinamarca", "35": "Bolívar", "36": "Boyacá",
        "37": "Caldas", "38": "Magdalena",
    },
}
STATE_CODES = {
    country: {normalize_name(name): code for code, name in names.items()}
    for country, names in STATE_NAMES.items()
}
STATE_POINTS = defaultdict(list)
for city in CITIES.values():
    if city.get("countrycode") in STATE_NAMES:
        STATE_POINTS[city["countrycode"], city.get("admin1code")].append(
            (float(city["latitude"]), float(city["longitude"]))
        )
# On normalize_name output.
STATE_NAME_NOISE = re.compile(r"\bjalisco (?:nueva generacion|new generation)\b|\bcartel(?:es)?(?: del?)? \w+|\b\w+ cartel\b")
ALIAS_PLACE_MIN_POPULATION = 15000


# ============================================================
# EVENT INPUT / CACHE
# ============================================================

def compact_text(
    text,
    max_chars
):
    text = re.sub(
        r"<[^>]+>",
        " ",
        str(
            text
            or
            ""
        )
    )

    text = re.sub(
        r"\s+",
        " ",
        text
    ).strip()

    if len(
        text
    ) <= max_chars:
        return text

    return (
        text[
            :max_chars
        ].rstrip()
        +
        "…"
    )


def event_categories(
    event
):
    categories = event.get(
        "categories"
    )

    if isinstance(
        categories,
        list
    ):
        return [
            str(
                category
            )
            for category
            in categories
            if category
        ]

    category = event.get(
        "category"
    )

    return (
        [
            str(
                category
            )
        ]
        if category
        else []
    )


def related_article_context(
    event
):
    related = event.get(
        "related_articles"
    )

    if not isinstance(
        related,
        list
    ):
        return []

    output = []

    for article in related[:3]:
        if not isinstance(
            article,
            dict
        ):
            continue

        title = compact_text(
            article.get(
                "title"
            ),
            300,
        )

        source = compact_text(
            article.get(
                "source"
            ),
            120,
        )

        original_title = compact_text(
            article.get(
                "original_title"
            ),
            300,
        )

        original_summary = compact_text(
            article.get(
                "original_summary"
            ),
            500,
        )

        if title or original_title:
            output.append(
                {
                    "title":
                        title,
                    "original_title":
                        original_title,
                    "original_summary":
                        original_summary,
                    "source":
                        source,
                }
            )

    return output


def event_ai_payload(
    event,
    index
):
    event_id = str(
        event.get(
            "id"
        )
        or
        f"event-{index}"
    )

    return {
        "event_id":
            event_id,

        "title":
            compact_text(
                event.get(
                    "title"
                ),
                650,
            ),

        "original_title":
            compact_text(
                event.get(
                    "original_title"
                ),
                650,
            ),

        "summary":
            compact_text(
                event.get(
                    "summary"
                ),
                900,
            ),

        "original_summary":
            compact_text(
                event.get(
                    "original_summary"
                ),
                900,
            ),

        "source":
            compact_text(
                event.get(
                    "source"
                ),
                180,
            ),

        "categories":
            event_categories(
                event
            ),

        "published":
            str(
                event.get(
                    "published"
                )
                or
                ""
            ),

        "related_articles":
            related_article_context(
                event
            ),
    }


def event_fingerprint(
    payload
):
    material = json.dumps(
        {
            "title":
                payload[
                    "title"
                ],
            "original_title":
                payload[
                    "original_title"
                ],
            "summary":
                payload[
                    "summary"
                ],
            "original_summary":
                payload[
                    "original_summary"
                ],
            "source":
                payload[
                    "source"
                ],
            "categories":
                payload[
                    "categories"
                ],
            "related_articles":
                payload[
                    "related_articles"
                ],
        },
        ensure_ascii=False,
        sort_keys=True,
    )

    return hashlib.sha256(
        material.encode(
            "utf-8"
        )
    ).hexdigest()


def is_cached(
    event,
    fingerprint
):
    """
    Automatic runs are NEW-EVENTS-ONLY.

    Once Gemini has completed geolocation for an event, that decision is
    frozen for all normal scheduled/daily runs. A later merge, translated
    title change, added source, category change, or fingerprint change does
    NOT send that historical event back to Gemini.

    The only exception is an explicit manual run with AI_GEO_FORCE=1.
    """

    # A forced refresh too large for one run's request cap marks every event
    # it covers; scheduled runs finish the marked ones (see main()).
    if FORCE_AI or event.get(REFRESH_PENDING_KEY):
        return False

    return (
        event.get(
            "ai_geo_complete"
        )
        is True
    )


# Set on every event a forced refresh covers, removed when the event's answer
# lands: the refresh then survives the per-run request cap.
REFRESH_PENDING_KEY = "ai_geo_refresh_pending"


# ============================================================
# STRUCTURED OUTPUT SCHEMA
# ============================================================

GEOLOCATION_SCHEMA = {
    "type": "object",
    "properties": {
        "results": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "event_id": {
                        "type": "string"
                    },
                    "country": {
                        "type": "string"
                    },
                    "country_iso2": {
                        "type": "string"
                    },
                    "city": {
                        "type": "string"
                    },
                    "region": {
                        "type": "string"
                    },
                    "precision": {
                        "type": "string",
                        "enum": [
                            "city",
                            "region",
                            "country",
                            "unknown",
                        ],
                    },
                    "confidence": {
                        "type": "number"
                    },
                    "latitude": {
                        "type": "number"
                    },
                    "longitude": {
                        "type": "number"
                    },
                    "location_is_inferred": {
                        "type": "boolean"
                    },
                    "evidence": {
                        "type": "string"
                    },
                    "reason": {
                        "type": "string"
                    },
                },
                "required": [
                    "event_id",
                    "country",
                    "country_iso2",
                    "city",
                    "region",
                    "precision",
                    "confidence",
                    "latitude",
                    "longitude",
                    "location_is_inferred",
                    "evidence",
                    "reason",
                ],
            },
        },
    },
    "required": [
        "results"
    ],
}


SYSTEM_INSTRUCTIONS = """
You are the geographic intelligence component of a counter-terrorism
situational-awareness map.

Your job is to determine WHERE THE EVENT DESCRIBED IN EACH NEWS ITEM OCCURRED,
or the best geographic location to which the event itself belongs.

This is a semantic reasoning task. Never assign a location merely because a
word is also the name of a city. For example, ordinary words such as Worth,
Mobile, Reading, Police, Nice, Orange, Bath, Sale, Union, Hope, State, or
Justice MUST NOT become cities unless the article context clearly uses them as
a geographic place.

Use all available context intelligently:
- explicit city, district, province, region, country;
- demonyms and nationalities;
- police/security/judicial institutions;
- terrorist or militant organisations;
- government bodies;
- public personalities;
- landmarks and facilities;
- related article titles from the same deduplicated event;
- geopolitical context and well-known entity-country relationships.

SOURCE-FIDELITY RULES:
- original_title and original_summary are source-of-record fields. title and
  summary may be AI-normalized English translations.
- If an English-normalized title/summary contains a city or country that is
  absent from, or conflicts with, the original-language source text, do not
  treat that generated place as evidence unless another independent article or
  concrete event fact supports it.
- A publisher's home country, website domain, ccTLD, language, Google News
  edition or query locale is not event-location evidence by itself.
- SOURCE-COUNTRY CONTRADICTION CHECK: if the normalized English title/summary
  places the event in the publisher's country, but the original-language title
  and summary do not support that country, treat the normalized location as
  suspected translation/publisher leakage. Require an explicit event fact or
  an independent same-incident source before accepting it. This applies even
  when the publisher country matches the article language or ccTLD.
- A related article can support geography only when it is clearly about the
  same real-world event. Do not let an unrelated article drag the event to the
  publisher's country.
- When geography remains unsupported after these checks, return unknown rather
  than pinning the event to a media outlet's country.
- MULTI-LOCATION EVENTS: when arrests, operations, seizures or attacks occur
  across several cities/regions, do not promote one city to event location
  merely because it is the capital, the newsroom, the ministry or the place
  mentioned most prominently. Return the common region or country unless the
  event has one genuine primary site.
- DIGITAL / NON-PHYSICAL EVENTS: a website shutdown, online propaganda item,
  cyber action, sanctions designation or platform/infrastructure decision does
  not automatically have a meaningful physical event location. Return unknown
  unless the event includes a concrete physical act (for example an arrest,
  raid, server seizure or attack) whose place is supported by the source.
- NATIONAL INSTITUTIONS: do not infer a capital city solely because a national
  ministry, military, police force, court or headquarters is mentioned. Use a
  city only when the text, a clearly identified facility, or independent
  event evidence supports that city; otherwise return region/country level.

IMPORTANT ORDER OF MEANING:
1. The actual place of the attack/arrest/trial/operation/financing event.
2. If no city can reasonably be determined, the relevant region.
3. If no region can reasonably be determined, the relevant country.
4. Never assign the publisher's home country merely because the publication is
   local/regional. Publisher geography can only corroborate a location already
   supported by the event text; it cannot create one.
5. Never use the headquarters, domain country, ccTLD or language of a media
   outlet as the event location.
6. A person's nationality or an organisation's home area is evidence, not
   automatically the event location. Use it only when the event semantics
   support that inference.
7. If several countries are mentioned, decide which country the EVENT belongs
   to, not which country merely appears first.
8. Prefer a country-level answer over inventing a city, especially for
   nationwide or multi-location reporting.
9. For a genuinely non-physical/global digital event, unknown is preferable to
   manufacturing a geographic pin from publisher, provider or sanctioning
   authority context.
10. Return unknown for physical events only when there truly is not enough
    information to associate the event with a country.

For city or region results, provide approximate latitude/longitude for that
place. For country-only results, latitude/longitude may be 0; the downstream
validator will place the event on the national capital.

country_iso2 must be a two-letter ISO 3166-1 alpha-2 code when a country is
known, otherwise an empty string.

confidence is between 0 and 1.
Keep evidence and reason concise.
"""


# ============================================================
# GEMINI INTERACTIONS API
# ============================================================

class GeminiIncompleteError(RuntimeError):
    """Interaction completed, but Gemini says the result is incomplete."""


class GeminiQuotaError(RuntimeError):
    """Free-tier quota/rate limit was reached."""


class GeminiTransientError(RuntimeError):
    """Temporary Gemini service/capacity problem after retries."""


class GeminiCallCapError(GeminiQuotaError):
    """This run's AI_GEO_MAX_CALLS_PER_RUN Gemini requests are spent."""


class GeminiFailureCapError(GeminiCallCapError):
    """This run's MAX_FAILED_REQUESTS_PER_RUN failed requests are spent."""


def failure_cap_error():
    return GeminiFailureCapError(
        f"Per-run cap of {MAX_FAILED_REQUESTS_PER_RUN} failed Gemini "
        "requests (5xx or timeout) reached."
    )


def after_failed_request(
    report,
    failures,
    failure_limit,
    attempt,
    batch_requests=None,
):
    """
    Count a failed request (a 5xx answer or a timeout) and log it when no
    retry follows. Returns True when this model may retry the batch; the
    run's failure cap raises GeminiFailureCapError, and the request kept
    for each later batch (batch_requests) GeminiReserveError.
    """

    global GEMINI_FAILED_REQUESTS

    GEMINI_FAILED_REQUESTS += 1

    if GEMINI_FAILED_REQUESTS >= MAX_FAILED_REQUESTS_PER_RUN:
        print(
            f"{report}; failed-request cap reached"
        )

        raise failure_cap_error()

    if (
        failures >= failure_limit
        or
        attempt >= REQUEST_ATTEMPTS
    ):
        print(
            f"{report}; no retry on this model"
        )

        return False

    # Checked before the retry's wait, which cannot change the answer.
    if (
        batch_requests is not None
        and
        batch_requests.reserve_reached()
    ):
        print(
            f"{report}; no retry, to keep a request "
            "for each later batch"
        )

        raise batch_requests.reserve_error()

    return True


class GeminiReserveError(GeminiTransientError):
    """Another request for this batch would take one kept for a later batch."""


class BatchRequests:
    """
    The requests one primary batch has sent.

    Its first request always goes, within the run's caps, and so does its
    first one on the fallback after the primary failed it. Any other one (a
    retry, a split half) goes only while it leaves a request for each batch
    still to come, so one failing batch can no longer leave the batches
    after it without a single request.
    """

    def __init__(
        self,
        later_batches=0,
    ):
        self.later_batches = later_batches
        self.sent = 0
        # Its requests up to this count go whatever the reserve.
        self.free = 1

    def allow_next(
        self,
    ):
        """The next request goes whatever the reserve."""

        self.free = self.sent + 1

    def reserve_reached(
        self,
    ):
        return (
            self.sent >= self.free
            and
            self.later_batches > 0
            and
            GEMINI_REQUESTS_SENT + self.later_batches
            >= MAX_CALLS_PER_RUN
        )

    def reserve_error(
        self,
    ):
        left = max(
            0,
            MAX_CALLS_PER_RUN - GEMINI_REQUESTS_SENT,
        )

        return GeminiReserveError(
            "No other request for this batch: the run has "
            f"{left} request(s) left for the "
            f"{self.later_batches} batch(es) after it."
        )


def extract_gemini_text(
    response_json
):
    """
    Extract final model text from Gemini Interactions API.

    An `incomplete` interaction is recoverable: the caller will retry the
    same events in smaller sub-batches instead of aborting the workflow.
    """

    status = str(
        response_json.get(
            "status",
            ""
        )
        or
        ""
    ).lower()

    if status == "incomplete":
        raise GeminiIncompleteError(
            "Gemini interaction status=incomplete"
        )

    if status == "budget_exceeded":
        raise GeminiIncompleteError(
            "Gemini interaction status=budget_exceeded"
        )

    if status in {
        "failed",
        "cancelled",
    }:
        raise RuntimeError(
            "Gemini interaction ended with status "
            f"{status}: "
            f"{response_json.get('error')}"
        )

    texts = []

    for step in response_json.get(
        "steps",
        []
    ):
        if not isinstance(
            step,
            dict
        ):
            continue

        if step.get(
            "type"
        ) != "model_output":
            continue

        content = step.get(
            "content",
            []
        )

        if isinstance(
            content,
            dict
        ):
            content = [
                content
            ]

        if not isinstance(
            content,
            list
        ):
            continue

        for part in content:
            if not isinstance(
                part,
                dict
            ):
                continue

            if (
                part.get(
                    "type"
                )
                ==
                "text"
            ):
                value = part.get(
                    "text",
                    ""
                )

                if value:
                    texts.append(
                        value
                    )

    return "".join(
        texts
    ).strip()

def call_gemini_batch(
    batch,
    instructions_override=None,
    model_override=None,
    model_attempts=MODEL_ATTEMPTS,
    batch_requests=None,
):
    """
    Run one Gemini interaction.

    HTTP 429 is surfaced as GeminiQuotaError.
    A 5xx or timeout is retried until this model has had model_attempts
    requests for the batch, then surfaced as GeminiTransientError.
    `incomplete` is surfaced as GeminiIncompleteError so the caller can
    recursively split the batch.
    A spent per-run request cap is surfaced as GeminiCallCapError, a spent
    failure cap as GeminiFailureCapError.
    A request that would take one kept for a later batch (batch_requests)
    is not sent: GeminiReserveError.
    """

    global GEMINI_REQUESTS_SENT

    api_key = os.getenv(
        "GEMINI_API_KEY"
    )

    if not api_key:
        raise RuntimeError(
            "GEMINI_API_KEY is missing. "
            "Create a GitHub Actions repository secret "
            "named GEMINI_API_KEY."
        )

    instructions = (
        instructions_override
        if instructions_override is not None
        else SYSTEM_INSTRUCTIONS
    )

    user_input = (
        "Geolocate every event below. "
        "Return exactly one result for every event_id. "
        "Do not omit an event. "
        "The location must describe the EVENT itself, "
        "not a coincidental place-name word.\n\n"
        +
        json.dumps(
            {
                "events":
                    batch
            },
            ensure_ascii=False,
        )
    )

    active_model = (
        model_override
        if model_override
        else GEMINI_MODEL
    )

    # Flash-Lite is an extraction/classification workload. Google recommends
    # minimal thinking for this use case. The rescue models get low thinking.
    thinking_level = (
        "minimal"
        if active_model
        in (
            GEMINI_MODEL,
            GEMINI_FALLBACK_MODEL,
        )
        else
        "low"
    )

    body = {
        "model":
            active_model,

        "input":
            user_input,

        "system_instruction":
            instructions,

        "store":
            False,

        "response_format": {
            "type":
                "text",

            "mime_type":
                "application/json",

            "schema":
                GEOLOCATION_SCHEMA,
        },

        "generation_config": {
            "max_output_tokens":
                24000,

            "thinking_level":
                thinking_level,
        },
    }

    headers = {
        "x-goog-api-key":
            api_key,

        "Content-Type":
            "application/json",
    }

    last_transient_status = None
    last_request_error = None

    # 5xx answers and timeouts this model has had for the batch.
    failures = 0
    failure_limit = max(
        1,
        min(
            model_attempts,
            REQUEST_ATTEMPTS,
        ),
    )

    for attempt in range(
        1,
        REQUEST_ATTEMPTS + 1,
    ):
        # Every request counts, retries and split halves included.
        if GEMINI_REQUESTS_SENT >= MAX_CALLS_PER_RUN:
            raise GeminiCallCapError(
                f"Per-run cap of {MAX_CALLS_PER_RUN} Gemini requests "
                "(AI_GEO_MAX_CALLS_PER_RUN) reached."
            )

        if GEMINI_FAILED_REQUESTS >= MAX_FAILED_REQUESTS_PER_RUN:
            raise failure_cap_error()

        # Any request but the batch's first, and its first on the fallback,
        # leaves one for each later batch (BatchRequests). A 429 retry is
        # checked after its wait, so the next batch does not meet the same
        # per-minute limit at once; a 5xx or timeout retry was checked
        # before its wait (after_failed_request).
        if (
            batch_requests is not None
            and
            batch_requests.reserve_reached()
        ):
            raise batch_requests.reserve_error()

        GEMINI_REQUESTS_SENT += 1

        if batch_requests is not None:
            batch_requests.sent += 1

        try:
            response = requests.post(
                GEMINI_INTERACTIONS_URL,
                headers=headers,
                json=body,
                timeout=REQUEST_TIMEOUT,
            )

            if response.status_code == 429:
                if "PerDay" in (response.text or ""):
                    # A daily quota: retrying before the reset (midnight
                    # Pacific) only wastes minutes of the workflow.
                    raise GeminiQuotaError(
                        f"Gemini daily quota reached for {active_model}."
                    )

                retry_after = response.headers.get(
                    "Retry-After"
                )

                if retry_after:
                    try:
                        delay = max(
                            10,
                            min(
                                180,
                                int(
                                    float(
                                        retry_after
                                    )
                                )
                            ),
                        )
                    except Exception:
                        delay = min(
                            120,
                            15 * attempt,
                        )
                else:
                    delay = min(
                        120,
                        (
                            15
                            *
                            attempt
                        )
                        +
                        random.uniform(
                            0,
                            5
                        ),
                    )

                print(
                    f"   Gemini quota/rate limit 429; "
                    f"attempt {attempt}/"
                    f"{REQUEST_ATTEMPTS}; "
                    f"retrying after {delay:.0f}s"
                )

                if attempt >= REQUEST_ATTEMPTS:
                    raise GeminiQuotaError(
                        "Gemini HTTP 429 quota/rate limit "
                        "after all retries."
                    )

                time.sleep(
                    delay
                )

                continue

            if response.status_code in {
                408,
                409,
                500,
                502,
                503,
                504,
            }:
                last_transient_status = (
                    response.status_code
                )

                failures += 1

                report = (
                    f"   Gemini temporary HTTP "
                    f"{response.status_code} on {active_model}; "
                    f"attempt {failures}/{failure_limit}"
                )

                if not after_failed_request(
                    report,
                    failures,
                    failure_limit,
                    attempt,
                    batch_requests,
                ):
                    raise GeminiTransientError(
                        "Gemini temporary HTTP "
                        f"{response.status_code} "
                        f"after {failures} attempt(s)."
                    )

                delay = min(
                    90,
                    (
                        12
                        *
                        attempt
                    )
                    +
                    random.uniform(
                        0,
                        5
                    ),
                )

                print(
                    f"{report}; retrying after {delay:.0f}s"
                )

                time.sleep(
                    delay
                )

                continue

            if response.status_code >= 400:
                raise RuntimeError(
                    "Gemini API error "
                    f"{response.status_code}: "
                    f"{response.text[:2200]}"
                )

            payload = response.json()

            output_text = extract_gemini_text(
                payload
            )

            if not output_text:
                raise GeminiIncompleteError(
                    "Gemini returned completed interaction "
                    "without model text."
                )

            try:
                parsed = json.loads(
                    output_text
                )

            except json.JSONDecodeError as error:
                raise GeminiIncompleteError(
                    "Gemini returned incomplete/invalid JSON: "
                    f"{error}"
                ) from error

            results = parsed.get(
                "results"
            )

            if not isinstance(
                results,
                list
            ):
                raise GeminiIncompleteError(
                    "Gemini JSON did not contain a results array."
                )

            time.sleep(
                REQUEST_PAUSE_SECONDS
            )

            return results

        except GeminiIncompleteError:
            # Do not burn five identical calls. The resilient caller will
            # immediately retry these events in smaller groups.
            raise

        except (
            requests.RequestException,
        ) as error:
            last_request_error = error

            failures += 1

            report = (
                f"   Gemini request error on {active_model}: "
                f"{error}; attempt {failures}/{failure_limit}"
            )

            if not after_failed_request(
                report,
                failures,
                failure_limit,
                attempt,
                batch_requests,
            ):
                raise GeminiTransientError(
                    "Gemini network request failed after "
                    f"{failures} attempt(s): {error}"
                ) from error

            delay = min(
                90,
                10 * attempt,
            )

            print(
                f"{report}; retrying in {delay}s"
            )

            time.sleep(
                delay
            )

    if last_transient_status is not None:
        raise GeminiTransientError(
            "Gemini temporary service error "
            f"{last_transient_status}."
        )

    if last_request_error is not None:
        raise GeminiTransientError(
            "Gemini request failed: "
            f"{last_request_error}"
        )

    raise GeminiTransientError(
        "Gemini batch request ended unexpectedly."
    )


def process_batch_resilient(
    batch,
    instructions_override=None,
    model_override=None,
    depth=0,
    model_attempts=MODEL_ATTEMPTS,
    batch_requests=None,
):
    """
    Process an event batch without ever failing the whole workflow merely
    because Gemini returned an incomplete result.

    Strategy:
      20 events -> if incomplete -> 10 + 10
      10 -> 5 + 5
      ...
      singleton still incomplete -> leave that one unlocated for next run.

    Quota and temporary service errors are re-raised so main() can checkpoint
    all completed work and exit cleanly. When the reserve for later batches
    (batch_requests) stops a split half, the answers already in hand are
    returned and the rest stays pending.
    """

    try:
        return call_gemini_batch(
            batch,
            instructions_override=
                instructions_override,
            model_override=
                model_override,
            model_attempts=
                model_attempts,
            batch_requests=
                batch_requests,
        )

    except GeminiIncompleteError as error:
        if len(
            batch
        ) <= 1:
            event_id = (
                batch[0].get(
                    "event_id",
                    "unknown"
                )
                if batch
                else
                "unknown"
            )

            print(
                f"   Gemini still incomplete for single event "
                f"{event_id}; no usable geolocation result returned."
            )

            return []

        midpoint = max(
            1,
            len(
                batch
            )
            //
            2
        )

        left = batch[
            :midpoint
        ]

        right = batch[
            midpoint:
        ]

        print(
            f"   Gemini returned incomplete for "
            f"{len(batch)} events; splitting into "
            f"{len(left)} + {len(right)}."
        )

        results = []

        for half in (
            left,
            right,
        ):
            try:
                results += process_batch_resilient(
                    half,
                    instructions_override=
                        instructions_override,
                    model_override=
                        model_override,
                    depth=
                        depth + 1,
                    model_attempts=
                        model_attempts,
                    batch_requests=
                        batch_requests,
                )

            except GeminiReserveError as error:
                if not results:
                    raise

                print(
                    f"   {error} The unanswered events stay pending."
                )

                break

        return results


def stop_using_fallback(
    error,
):
    """The fallback's quota answered 429: the primary carries on alone."""

    global GEMINI_FALLBACK_SPENT

    GEMINI_FALLBACK_SPENT = True

    print(
        f"   {error} {GEMINI_FALLBACK_MODEL} is not used "
        "again in this run."
    )


def process_batch_with_fallback(
    batch,
    model,
    later_batches=0,
):
    """
    Answer one primary batch despite a temporary failure of its model.

    Returns (results, model for the next batch). results is None when the
    failure leaves this batch to a later run. With a fallback set, the
    primary's first 5xx or timeout moves the batch to it, and the fallback
    gets MODEL_ATTEMPTS requests of its own. The run stays on the fallback
    while it answers: each further try of a failing primary would count
    toward the failed-request cap. A batch left unanswered sends the next
    one to the primary, so a fallback that is down as well cannot end a run
    the primary could finish.

    The primary's quota (HTTP 429) stops the run through main()'s
    checkpoint. The fallback's quota does not: the fallback is not used
    again in this run, and the batch waits for a later run.

    later_batches is the number of batches still to come in this run: no
    retry or split half takes the request kept for each of them
    (BatchRequests).
    """

    can_fall_back = bool(
        GEMINI_FALLBACK_MODEL
        and
        not GEMINI_FALLBACK_SPENT
        and
        model != GEMINI_FALLBACK_MODEL
    )

    batch_requests = BatchRequests(
        later_batches
    )

    try:
        return (
            process_batch_resilient(
                batch,
                model_override=
                    model,
                model_attempts=
                    1 if can_fall_back else MODEL_ATTEMPTS,
                batch_requests=
                    batch_requests,
            ),
            model,
        )

    except GeminiReserveError as error:
        print(
            f"   {error}"
        )

        return None, GEMINI_MODEL

    except GeminiCallCapError:
        raise

    except GeminiQuotaError as error:
        # The primary's own quota stops the run; the fallback's does not.
        if model == GEMINI_MODEL:
            raise

        stop_using_fallback(
            error
        )

        return None, GEMINI_MODEL

    except GeminiTransientError as error:
        print(
            f"   {model} temporarily unavailable: {error}"
        )

        if not can_fall_back:
            return None, GEMINI_MODEL

    print(
        f"   Trying this batch on {GEMINI_FALLBACK_MODEL}."
    )

    # The failover is not a retry of the primary: it goes whatever the
    # reserve. If the fallback answers, the run answers as many batches
    # either way, and the batch that waits is the last one instead of this
    # one, which holds newer arrivals. Its retries and split halves keep
    # the reserve.
    batch_requests.allow_next()

    try:
        return (
            process_batch_resilient(
                batch,
                model_override=
                    GEMINI_FALLBACK_MODEL,
                model_attempts=
                    MODEL_ATTEMPTS,
                batch_requests=
                    batch_requests,
            ),
            GEMINI_FALLBACK_MODEL,
        )

    except GeminiReserveError as error:
        print(
            f"   {error}"
        )

        return None, GEMINI_MODEL

    except GeminiCallCapError:
        raise

    except GeminiQuotaError as error:
        stop_using_fallback(
            error
        )

        return None, GEMINI_MODEL

    except GeminiTransientError as error:
        print(
            f"   {GEMINI_FALLBACK_MODEL} temporarily "
            f"unavailable: {error}"
        )

        return None, GEMINI_MODEL


# ============================================================
# GEO VALIDATION / RESOLUTION
# ============================================================

def confidence_label(
    score
):
    try:
        score = float(
            score
        )
    except Exception:
        score = 0.0

    if score >= 0.82:
        return "high"

    if score >= 0.58:
        return "medium"

    return "low"


def valid_coordinates(
    latitude,
    longitude
):
    try:
        latitude = float(
            latitude
        )
        longitude = float(
            longitude
        )
    except Exception:
        return False

    return (
        -90
        <=
        latitude
        <=
        90

        and

        -180
        <=
        longitude
        <=
        180

        and

        not (
            abs(
                latitude
            )
            <
            0.000001

            and

            abs(
                longitude
            )
            <
            0.000001
        )
    )


def resolve_country_code(
    result
):
    code = str(
        result.get(
            "country_iso2"
        )
        or
        ""
    ).strip().upper()

    if code in COUNTRY_BY_CODE:
        return code

    country_name = str(
        result.get(
            "country"
        )
        or
        ""
    ).strip()

    normalized = normalize_name(
        country_name
    )

    alias_code = next((code for name, code in COUNTRY_NAME_ALIASES.items()
                       if normalize_name(name) == normalized), None)

    if (
        alias_code
        and
        alias_code
        in COUNTRY_BY_CODE
    ):
        return alias_code

    country = COUNTRY_BY_NAME.get(
        country_name.casefold()
    )

    if country:
        return (
            country.get(
                "iso"
            )
            or
            ""
        ).upper()

    # Fuzzy country-name fallback only AFTER AI has decided the country.
    best = None
    best_score = 0.0

    for name, candidate in COUNTRY_BY_NAME.items():
        score = SequenceMatcher(
            None,
            normalized,
            normalize_name(
                name
            ),
        ).ratio()

        if score > best_score:
            best_score = score
            best = candidate

    if (
        best
        and
        best_score
        >=
        0.88
    ):
        return (
            best.get(
                "iso"
            )
            or
            ""
        ).upper()

    return ""


def named_states(country_code, context):
    """The STATE_NAMES of the country the text names, longest first so 'Valle
    del Cauca' is not read as Cauca. A cartel's name says nothing of the place."""
    states = STATE_CODES.get(country_code)
    if not states:
        return set()
    text = " " + STATE_NAME_NOISE.sub(" ", normalize_name(context)) + " "
    found = set()
    for name in sorted(states, key=len, reverse=True):
        if " " + name + " " in text:
            found.add(states[name])
            text = text.replace(" " + name + " ", " ")
    return found


def city_in_named_state(candidates, country_code, context):
    """The namesake of the one state the text names (Balboa with Cauca, not Balboa
    in Risaralda); within that state, its most populous entry. Any namesake
    counts, by main name or alias: Matamoros in Tamaulipas is 'Heroica Matamoros'."""
    states = named_states(country_code, context)
    matches = [city for city in candidates
               if city.get("countrycode") == country_code and city.get("admin1code") in states]
    if len({city.get("admin1code") for city in matches}) != 1:
        return None
    return max(matches, key=lambda city: city.get("population") or 0)


def resolve_city(city_name, country_code, latitude=None, longitude=None, context=""):
    # The model's own point, when given, picks among same-country namesakes; so
    # does the state the text names, when it is given a text.
    from daily_reliability import canonical_city
    name = normalize_name(city_name)
    pool = CITY_INDEX.get(name, [])
    city = canonical_city(pool, name, country_code, latitude, longitude)
    if city is None and context:
        city = city_in_named_state(pool, country_code, context)
    return city


def resolve_capital(
    country_code
):
    country = COUNTRY_BY_CODE.get(
        country_code
    )

    if not country:
        return None

    capital = country.get(
        "capital"
    )

    if not capital:
        return None

    # A capital is the named national seat, not a namesake choice: the most
    # populous exact same-country match (Washington, D.C. among 16
    # Washingtons, Hanoi, San José). CITY_INDEX is sorted by population.
    wanted = normalize_name(
        capital
    )

    for city in CITY_INDEX.get(wanted, []):
        if (
            city.get("countrycode") == country_code
            and
            wanted in {
                normalize_name(city.get("name")),
                normalize_name(city.get("asciiname")),
            }
        ):
            return city

    return resolve_city(
        capital,
        country_code
    )


def country_place_within(
    latitude,
    longitude,
    country_code,
    km,
):
    """Whether a GeoNames place of the country lies within km of the point."""
    from daily_reliability import distance_km
    band = km / 110.0
    return any(
        abs(lat - latitude) <= band
        and distance_km(latitude, longitude, lat, lon) <= km
        for lat, lon in COUNTRY_POINTS.get(country_code, ())
    )


def named_place_points(name, country_code):
    """Points of a place a headline names (normalized name, country): a state
    stands for all its places, a town for all its namesakes. An alias must belong
    to a real town: short aliases of villages collide with ordinary words."""
    state = STATE_CODES.get(country_code, {}).get(name)
    if state:
        return STATE_POINTS[country_code, state]
    pool = [city for city in CITY_INDEX.get(name, ()) if city.get("countrycode") == country_code]
    if not any(name in {normalize_name(city.get("name")), normalize_name(city.get("asciiname"))}
               or (city.get("population") or 0) >= ALIAS_PLACE_MIN_POPULATION for city in pool):
        return []
    return [(float(city["latitude"]), float(city["longitude"])) for city in pool]


# A model point this far from every place of its country, whose mirror
# (lat, -lon) lies within SIGN_FLIP_MATCH_KM of one, lost its minus sign.
# The every-run repair of stored points reaches 300 km (Segou, Mali, stored
# 363 km from the country), a reach reviewed against the whole database.
SIGN_FLIP_FAR_KM = 500
SIGN_FLIP_REPAIR_FAR_KM = 300
SIGN_FLIP_MATCH_KM = 50


def flipped_longitude(
    latitude,
    longitude,
    country_code,
    far_km=SIGN_FLIP_FAR_KM,
):
    """
    The negated longitude when only it puts the point in its country, else None.

    Sinaloa at 24.54, 107.55 is in China and Cauca at 2.44, 76.61 in the
    Indian Ocean; their mirrors lie in Mexico and Colombia. Overseas departments
    (Réunion coded FR) and maritime points have no such mirror and keep their
    coordinates: distance alone never moves a point to a capital.
    """
    if not country_code or not valid_coordinates(latitude, longitude):
        return None

    latitude = float(latitude)
    longitude = float(longitude)

    if longitude == 0 or country_place_within(
        latitude, longitude, country_code, far_km
    ):
        return None

    if country_place_within(
        latitude, -longitude, country_code, SIGN_FLIP_MATCH_KM
    ):
        return -longitude

    return None


def store_ai_point(
    event,
    result,
    country_code,
):
    """Store the model's own coordinates, restoring a dropped minus sign."""
    event["latitude"] = float(
        result["latitude"]
    )

    event["longitude"] = float(
        result["longitude"]
    )

    corrected = flipped_longitude(
        event["latitude"],
        event["longitude"],
        country_code,
    )

    if corrected is not None:
        event["longitude"] = corrected
        event["ai_geo_coordinate_correction"] = "longitude_sign"


def place_on_capital(
    event,
    capital,
):
    event["city"] = (
        capital.get(
            "name"
        )
    )

    event["latitude"] = float(
        capital.get(
            "latitude"
        )
    )

    event["longitude"] = float(
        capital.get(
            "longitude"
        )
    )

    event["location_precision"] = (
        "country_capital"
    )

    event["location_method"] = (
        "ai_country_capital"
    )


def clear_location(
    event
):
    event["city"] = None
    event["region"] = None
    event["country"] = None
    event["country_code"] = None
    event["latitude"] = None
    event["longitude"] = None
    event["location_precision"] = "unlocated"
    event["location_confidence"] = "low"
    event["location_confidence_score"] = 0.0
    event["location_method"] = "ai_unlocated"
    event["location_evidence"] = []
    event["excluded_from_map"] = False


def state_named_answer(event, result):
    """An answer naming a namesake the model's point cannot settle, moved onto
    the namesake of the state the text names. Any other answer stays as it is."""
    from map_evidence_integrity import event_place_text
    place = (result.get("city"), result.get("country_code"), result.get("latitude"), result.get("longitude"))
    if result.get("precision") != "city" or not result.get("city") or resolve_city(*place):
        return result
    context = " ".join((event_place_text(event), str(result.get("region") or ""), str(result.get("evidence") or "")))
    city = resolve_city(*place, context)
    if city is None:
        return result
    return dict(result, city=city["name"], latitude=float(city["latitude"]), longitude=float(city["longitude"]))


def apply_ai_result(
    event,
    result,
    fingerprint
):
    from daily_reliability import city_resolution_guard
    from map_evidence_integrity import repair_text
    result = city_resolution_guard(event, state_named_answer(event, dict(
        result, country_code=resolve_country_code(result), city=repair_text(result.get('city')))),
                                   CITY_INDEX, normalize_name)
    issue = result.get('_city_validation_issue')
    if issue:
        event['geolocation_review_required'] = True
        event['geolocation_validation_issue'] = issue
        event['geolocation_requested_city'] = result.get('_requested_city')
    else:
        for field in ('geolocation_review_required', 'geolocation_validation_issue', 'geolocation_requested_city'):
            event.pop(field, None)
    event.pop("ai_geo_coordinate_correction", None)
    clear_location(
        event
    )

    confidence = max(
        0.0,
        min(
            1.0,
            float(
                result.get(
                    "confidence"
                )
                or
                0.0
            ),
        ),
    )

    precision = str(
        result.get(
            "precision"
        )
        or
        "unknown"
    ).strip().lower()

    country_code = resolve_country_code(
        result
    )

    country = COUNTRY_BY_CODE.get(
        country_code
    )

    city_name = str(
        result.get(
            "city"
        )
        or
        ""
    ).strip()

    region_name = repair_text(
        result.get(
            "region"
        )
    ).strip()

    evidence = repair_text(
        result.get(
            "evidence"
        )
    ).strip()

    reason = str(
        result.get(
            "reason"
        )
        or
        ""
    ).strip()

    event["ai_geo_version"] = (
        AI_GEO_VERSION
    )

    event["ai_geo_complete"] = True
    # This answer completes the event's part of a forced refresh.
    event.pop(REFRESH_PENDING_KEY, None)

    event["ai_geo_fingerprint"] = (
        fingerprint
    )

    event["ai_geo_model"] = (
        GEMINI_MODEL
    )

    event["ai_geo_reason"] = reason

    event["ai_geo_inferred"] = bool(
        result.get(
            "location_is_inferred"
        )
    )

    event["location_confidence_score"] = (
        round(
            confidence,
            3
        )
    )

    event["location_confidence"] = (
        confidence_label(
            confidence
        )
    )

    event["location_evidence"] = (
        [
            evidence
        ]
        if evidence
        else []
    )

    if country:
        event["country"] = (
            country.get(
                "name"
            )
        )

        event["country_code"] = (
            country_code
        )

    if issue:
        # The model supplied a locality that cannot be resolved uniquely. A
        # capital marker would imply an unrelated location, so retain its
        # country and requested locality for review without an invented point.
        event['location_method'] = 'unresolved_city_no_capital_fallback'
        event['location_confidence'] = 'low'
        event['location_confidence_score'] = 0.0
        event['location_review_reason'] = (
            'The requested locality could not be resolved unambiguously; '
            'a country capital is not evidence of the incident location.'
        )
        return

    # --------------------------------------------------------
    # CITY
    # --------------------------------------------------------

    if (
        precision
        ==
        "city"

        and

        country_code

        and

        city_name
    ):
        city = resolve_city(
            city_name,
            country_code,
            result.get(
                "latitude"
            ),
            result.get(
                "longitude"
            ),
        )

        if city:
            event["city"] = (
                city.get(
                    "name"
                )
            )

            event["latitude"] = float(
                city.get(
                    "latitude"
                )
            )

            event["longitude"] = float(
                city.get(
                    "longitude"
                )
            )

            event["location_precision"] = (
                "city"
            )

            event["location_method"] = (
                "ai_city_geonames"
            )

            return

        # AI chose the city semantically but GeoNames could not resolve
        # its English/transliterated name. Use AI's coordinates when they
        # are valid instead of throwing away the semantic decision.
        if valid_coordinates(
            result.get(
                "latitude"
            ),
            result.get(
                "longitude"
            ),
        ):
            event["city"] = city_name

            store_ai_point(
                event,
                result,
                country_code,
            )

            event["location_precision"] = (
                "city"
            )

            event["location_method"] = (
                "ai_city_coordinates"
            )

            return

    # --------------------------------------------------------
    # REGION
    # --------------------------------------------------------

    if (
        precision
        ==
        "region"

        and

        country_code
    ):
        if valid_coordinates(
            result.get(
                "latitude"
            ),
            result.get(
                "longitude"
            ),
        ):
            event["region"] = (
                region_name
                or
                city_name
                or
                event[
                    "country"
                ]
            )

            store_ai_point(
                event,
                result,
                country_code,
            )

            event["location_precision"] = (
                "region"
            )

            event["location_method"] = (
                "ai_region_coordinates"
            )

            return

    # --------------------------------------------------------
    # COUNTRY / FALLBACK TO CAPITAL
    #
    # Also used when AI identified the country correctly but the city
    # could not be validated.
    # --------------------------------------------------------

    if country_code:
        capital = resolve_capital(
            country_code
        )

        if capital:
            place_on_capital(
                event,
                capital,
            )

            return

    # --------------------------------------------------------
    # TRUE UNKNOWN
    # --------------------------------------------------------

    event["location_precision"] = (
        "unlocated"
    )

    event["location_method"] = (
        "ai_unlocated"
    )


# ============================================================
# QUOTA-SAFE CHECKPOINTS
# ============================================================

def save_checkpoint(data, label):
    """Atomically preserve completed geolocation batches for the next run."""
    from map_evidence_integrity import filter_reviewed
    data["events"] = filter_reviewed(data.get("events", []))
    data["number_of_events"] = len(data["events"])
    temporary = str(OUTPUT_FILE) + ".tmp"
    try:
        with open(temporary, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            # The same bytes as every other events.json writer.
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, OUTPUT_FILE)
    finally:
        if os.path.exists(temporary):
            os.remove(temporary)
    print(f"   Checkpoint saved: {label}")


def quota_or_capacity_error(
    error,
):
    message = str(
        error
    ).casefold()

    return (
        "429" in message
        or
        "resource_exhausted" in message
        or
        "too_many_requests" in message
        or
        "quota" in message
        or
        "rate limit" in message
        or
        "rate-limit" in message
    )


def reset_rescue_state(
    event,
):
    event["ai_geo_rescue_complete"] = False
    event["ai_geo_rescue_status"] = None
    event["ai_geo_rescue_model"] = None
    event["ai_geo_rescue_reason"] = None


def prepare_pending_event(
    event,
):
    """
    AI-only mapping safeguard.

    An event no AI version has processed yet has its old/legacy (lexical)
    geolocation removed before API processing. If quota is reached, remaining
    events stay unlocated (and therefore hidden from the map) rather than
    showing a lexical false positive. Events an AI version has answered never
    come here: they keep their point until their own batch is answered.
    """

    clear_location(
        event
    )

    event["ai_geo_complete"] = False
    reset_rescue_state(
        event
    )
    event["ai_geo_version"] = AI_GEO_VERSION
    event["ai_geo_model"] = None
    event["ai_geo_reason"] = (
        "Awaiting Gemini semantic geolocation"
    )
    event["location_method"] = (
        "awaiting_ai_geolocation"
    )


# ============================================================
# RESCUE PASS
# ============================================================

def mark_rescue_complete(
    event,
    status,
    reason=None,
    model=None,
):
    """
    Freeze the automatic rescue decision for this event.

    Normal scheduled runs will never send it to the rescue model again.
    AI_GEO_FORCE=1 resets the rescue state when the forced primary answer is
    applied.
    """
    event["ai_geo_rescue_complete"] = True
    event["ai_geo_rescue_status"] = status
    event["ai_geo_rescue_model"] = model or GEMINI_RESCUE_MODEL
    event["ai_geo_rescue_reason"] = (
        str(reason)[:1000]
        if reason
        else None
    )


RESCUE_INSTRUCTIONS = """
You are doing a second-pass geographic inference for counter-terrorism news
events that the first AI pass could not associate with a country.

For each event, make a strong but reasoned attempt to identify the MOST LIKELY
country to which the event itself belongs. Use semantic knowledge of people,
organisations, security agencies, courts, local media, regions, landmarks,
demonym/nationality and geopolitical context. Do not mistake ordinary English
words for place names.

Prefer country-level inference over returning unknown. Do NOT invent a city if
only the country can be supported.

Return unknown only when even the country genuinely cannot be inferred.
"""


def rescue_unknown_events(
    unresolved
):
    """
    Return (results, completed_attempt_ids), where completed_attempt_ids
    maps each event id to the rescue model that handled it.

    An event is added to completed_attempt_ids only when its rescue batch
    completed without quota/transient failure. Those events may therefore be
    frozen after this one automatic rescue. If Gemini is unavailable, the
    affected batch is NOT frozen and may be retried on a later run.
    """
    if not unresolved:
        return [], {}
    if not GEMINI_RESCUE_BILLING_VERIFIED or not GEMINI_RESCUE_MODELS:
        print(
            "   Optional Gemini rescue paused: verify this project's billing "
            "tier and 3.8 Flash limits in Google AI Studio before enabling. "
            "No rescue API request; candidates remain retryable."
        )
        return [], {}

    batches = []

    for start in range(
        0,
        len(
            unresolved
        ),
        BATCH_SIZE,
    ):
        batches.append(
            unresolved[
                start:
                start + BATCH_SIZE
            ]
        )

    results = []
    completed_attempt_ids = {}

    rescue_instructions = (
        SYSTEM_INSTRUCTIONS
        +
        "\n\n"
        +
        RESCUE_INSTRUCTIONS
    )

    global GEMINI_RESCUE_MODEL
    models = list(GEMINI_RESCUE_MODELS)

    for number, batch in enumerate(
        batches,
        start=1,
    ):
        print(
            f"   Gemini rescue batch "
            f"{number}/{len(batches)} "
            f"({len(batch)} events)"
        )

        try:
            while True:
                GEMINI_RESCUE_MODEL = models[0]
                try:
                    batch_results = process_batch_resilient(
                        batch,
                        instructions_override=
                            rescue_instructions,
                        model_override=
                            GEMINI_RESCUE_MODEL,
                    )
                    break
                except GeminiCallCapError:
                    # The run's request cap, not this model's quota.
                    raise
                except GeminiQuotaError as error:
                    # This model's free quota is spent: the next one has its own.
                    models.pop(0)
                    if not models:
                        raise
                    print(
                        f"   Rescue quota reached on {GEMINI_RESCUE_MODEL} ({error}); "
                        f"switching to {models[0]}."
                    )

            results.extend(
                batch_results
            )

            completed_attempt_ids.update(
                (
                    str(
                        item.get(
                            "event_id"
                        )
                    ),
                    GEMINI_RESCUE_MODEL,
                )
                for item in batch
                if item.get(
                    "event_id"
                )
            )

        except (
            GeminiQuotaError,
            GeminiTransientError,
        ) as error:
            print(
                "   Gemini rescue unavailable for the rest "
                f"of this run: {error}"
            )
            print(
                "   Keeping all valid primary-model locations."
            )
            break

    return results, completed_attempt_ids


# ============================================================
# STORED-LOCATION REPAIRS (NO AI)
# ============================================================

def repair_stored_locations(
    events,
):
    """
    Correct points stored by earlier versions, on every run, without AI.

    Idempotent: a repaired record no longer matches its rule. No request is
    sent, and nothing is re-queued for Gemini or flagged for review.
    """
    counts = Counter()

    for event in events:
        latitude = event.get("latitude")
        longitude = event.get("longitude")
        country_code = event.get("country_code")

        # The rescue found no country: no low-confidence point may remain.
        if (
            event.get("ai_geo_rescue_status") == "unlocated_final"
            and event.get("excluded_from_map") is True
            and (latitude is not None or longitude is not None)
        ):
            event.update(city=None, region=None, latitude=None, longitude=None)
            counts["unlocated_final_cleared"] += 1
            continue

        # Region/city coordinates with a dropped minus sign (Colombia and
        # Mexico drawn in Asia). Reviewed against the whole database, the
        # 300 km reach selects exactly the 14 audited records (9 CO, 4 MX,
        # 1 ML); maritime and overseas-territory points have no mirror.
        if event.get("location_method") in {
            "ai_region_coordinates",
            "ai_city_coordinates",
        }:
            corrected = flipped_longitude(
                latitude,
                longitude,
                country_code,
                SIGN_FLIP_REPAIR_FAR_KM,
            )
            if corrected is not None:
                event["longitude"] = corrected
                event["ai_geo_coordinate_correction"] = "longitude_sign"
                counts["longitude_sign"] += 1
            continue

        # A country-level answer the old capital lookup could not place
        # (Washington, Hanoi and San José each have same-country namesakes).
        # A requested locality that failed is not a country-level answer.
        if (
            event.get("location_method") == "ai_unlocated"
            and event.get("ai_geo_complete") is True
            and country_code
            and not event.get("city")
            and not event.get("geolocation_validation_issue")
            and latitude is None
            and longitude is None
        ):
            capital = resolve_capital(
                country_code
            )
            if capital:
                place_on_capital(
                    event,
                    capital,
                )
                counts["capital_placed"] += 1

    print(
        "Stored-location repair (no AI): "
        f"{counts['longitude_sign']} longitude sign(s) restored"
    )
    print(
        "Stored-location repair (no AI): "
        f"{counts['capital_placed']} country-level event(s) placed on the capital"
    )
    print(
        "Stored-location repair (no AI): "
        f"{counts['unlocated_final_cleared']} unlocated_final point(s) cleared"
    )

    return counts


# ============================================================
# MAIN
# ============================================================

def load_preserved_event_ids():
    """Optional per-run protection of pre-existing locations/AI decisions."""
    path = os.getenv("AI_GEO_PRESERVE_IDS_FILE", "")
    if not path:
        return set()
    if FORCE_AI:
        raise RuntimeError("Existing-location protection cannot be combined with forced geolocation.")
    with open(path, encoding="utf-8") as handle:
        ids = json.load(handle)
    if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids):
        raise RuntimeError("Invalid existing-location protection file; geolocation stopped.")
    return set(ids)


def utc_timestamp(value):
    """An ISO 8601 date as a UTC timestamp, or None when it cannot be read."""
    if not value:
        return None
    try:
        moment = datetime.fromisoformat(str(value).strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.timestamp()


def arrival_order(event):
    """
    Sort key, newest arrival first. An event arrives when it reaches the
    database (added_at, recorded since 26 Nov 2026), else with its article;
    within one arrival, the newest article goes first. Undated events last.
    """
    published = utc_timestamp(event.get("published"))
    arrived = utc_timestamp(event.get("added_at"))
    if arrived is None:
        arrived = published
    return (
        -arrived if arrived is not None else math.inf,
        -published if published is not None else math.inf,
    )


def main():
    preserved_event_ids = load_preserved_event_ids()
    print()
    print("=" * 72)
    print("CT ATLAS Intelligence Map")
    print("GEMINI AI-FIRST GEOLOCATION V5.2 — ONE-SHOT RESCUE + CHECKPOINTS")
    print("=" * 72)
    print(
        f"Primary model: {GEMINI_MODEL}"
    )
    print(
        f"Rescue models (configured only): {', '.join(GEMINI_RESCUE_MODELS)}"
    )
    print(
        "Rescue API access: "
        + ("allowed after project billing verification" if GEMINI_RESCUE_BILLING_VERIFIED
           else "PAUSED pending project-specific billing/rate-limit verification")
    )
    print(
        f"Batch size: {BATCH_SIZE}"
    )
    print(
        f"Gemini request cap per run: {MAX_CALLS_PER_RUN}"
    )
    print(
        f"Gemini failed-request cap per run: {MAX_FAILED_REQUESTS_PER_RUN}"
    )
    print(
        f"Force refresh: {FORCE_AI}"
    )

    print(
        "Automatic mode: NEW EVENTS ONLY"
        if not FORCE_AI
        else
        "Automatic mode overridden: FULL MANUAL AI REFRESH"
    )
    print(
        "Primary thinking: minimal"
    )
    print(
        "Incomplete handling: recursive batch split"
    )

    if not os.getenv(
        "GEMINI_API_KEY"
    ):
        raise RuntimeError(
            "GEMINI_API_KEY is not available to geolocate.py."
        )

    with open(
        INPUT_FILE,
        "r",
        encoding="utf-8",
    ) as file:
        data = json.load(
            file
        )

    events = data.get(
        "events",
        []
    )

    print(
        f"Events loaded: {len(events)}"
    )

    pending = []
    fingerprints = {}
    payload_by_id = {}
    event_by_id = {}

    cached_count = 0
    cleared_count = 0

    for index, event in enumerate(
        events
    ):
        # Protected events never enter primary or rescue processing, unless a
        # forced refresh still has to reach them.
        if str(event.get("id", "")) in preserved_event_ids and not event.get(REFRESH_PENDING_KEY):
            cached_count += 1
            continue

        payload = event_ai_payload(
            event,
            index,
        )

        event_id = payload[
            "event_id"
        ]

        # Ensure uniqueness even if legacy records share an id.
        if event_id in event_by_id:
            event_id = (
                event_id
                +
                "-"
                +
                str(
                    index
                )
            )

            payload[
                "event_id"
            ] = event_id

        fingerprint = event_fingerprint(
            payload
        )

        fingerprints[
            event_id
        ] = fingerprint

        payload_by_id[
            event_id
        ] = payload

        event_by_id[
            event_id
        ] = event

        if is_cached(
            event,
            fingerprint
        ):
            cached_count += 1
            continue

        # A forced refresh or an omitted/unreached batch must not erase an
        # AI point: apply_ai_result clears each event when its answer lands.
        if not event.get(
            "ai_geo_version"
        ):
            prepare_pending_event(
                event
            )

            cleared_count += 1

        pending.append(
            payload
        )

    if FORCE_AI and not any(event.get(REFRESH_PENDING_KEY) for event in event_by_id.values()):
        # A new forced refresh: mark every event it covers, so the scheduled
        # runs carry on with whatever this run's request cap leaves (a manual
        # run while a refresh is under way continues that refresh instead).
        for item in pending:
            event_by_id[item["event_id"]][REFRESH_PENDING_KEY] = True

    def answered_by_current_engine(item):
        event = event_by_id[item["event_id"]]
        return (
            event.get("ai_geo_complete") is True
            and event.get("ai_geo_version") == AI_GEO_VERSION
            and event.get("ai_geo_fingerprint") == fingerprints[item["event_id"]]
        )

    # New events first, then a refresh's remaining events; within them, the
    # ones the current engine has not answered for their content, then the
    # newest arrivals. Since 26 Nov 2026 the map's periods count an event
    # from its added_at too: a late article added in this run belongs to
    # today's 24-hour view, so it no longer waits behind older arrivals
    # whose articles are newer.
    pending.sort(
        key=lambda item: (
            bool(event_by_id[item["event_id"]].get(REFRESH_PENDING_KEY)) and not FORCE_AI,
            answered_by_current_engine(item),
            *arrival_order(event_by_id[item["event_id"]]),
        )
    )

    if cleared_count:
        save_checkpoint(
            data,
            "pending legacy locations cleared",
        )

    print(
        f"Gemini cached: {cached_count}"
    )

    print(
        f"Gemini to process: {len(pending)}"
    )

    completed = 0
    batch_model = GEMINI_MODEL

    if pending:
        total_batches = math.ceil(
            len(
                pending
            )
            /
            BATCH_SIZE
        )

        # A later batch keeps a request when it holds an event with no
        # answer yet, which the map cannot show. A refresh's events keep
        # their AI points meanwhile, so their batches keep none from them.
        awaits_answer = [
            any(
                event_by_id[item["event_id"]].get("ai_geo_complete")
                is not True
                for item in pending[first:first + BATCH_SIZE]
            )
            for first in range(
                0,
                len(pending),
                BATCH_SIZE,
            )
        ]

        for start in range(
            0,
            len(
                pending
            ),
            BATCH_SIZE,
        ):
            batch_number = (
                start
                //
                BATCH_SIZE
                +
                1
            )

            batch = pending[
                start:
                start + BATCH_SIZE
            ]

            print()
            print(
                f"Gemini batch "
                f"{batch_number}/{total_batches} "
                f"— {len(batch)} events"
            )

            try:
                results, batch_model = process_batch_with_fallback(
                    batch,
                    batch_model,
                    later_batches=
                        sum(awaits_answer[batch_number:]),
                )

            except GeminiQuotaError as error:
                print()
                print(
                    "Gemini failed-request cap for this run reached."
                    if isinstance(error, GeminiFailureCapError)
                    else
                    "Gemini request cap for this run reached."
                    if isinstance(error, GeminiCallCapError)
                    else
                    "Gemini quota/capacity temporarily unavailable."
                )
                print(
                    f"Reason: {error}"
                )
                print(
                    "Progress is saved. The next workflow run will "
                    "resume with only the remaining unprocessed events."
                )

                save_checkpoint(
                    data,
                    "quota/capacity-safe partial progress",
                )

                break

            if results is None:
                print(
                    "   This batch stays pending for a later "
                    "run; the next batch goes on."
                )

                continue

            result_by_id = {
                str(
                    result.get(
                        "event_id"
                    )
                ):
                    result
                for result
                in results
                if result.get(
                    "event_id"
                )
            }

            missing = []

            for payload in batch:
                event_id = payload[
                    "event_id"
                ]

                result = result_by_id.get(
                    event_id
                )

                if result is None:
                    missing.append(
                        event_id
                    )
                    continue

                # A new primary answer reopens the one automatic rescue.
                reset_rescue_state(
                    event_by_id[
                        event_id
                    ]
                )

                apply_ai_result(
                    event_by_id[
                        event_id
                    ],
                    result,
                    fingerprints[
                        event_id
                    ],
                )

                event_by_id[
                    event_id
                ]["ai_geo_model"] = batch_model

                completed += 1

            # Gemini omitted them, or the reserve for later batches kept
            # a split half from being sent.
            if missing:
                print(
                    f"   {len(missing)} event(s) of this batch got no "
                    "answer; they stay pending for a later run."
                )

                print(
                    "   Missing IDs: "
                    +
                    ", ".join(
                        missing[:10]
                    )
                )

            print(
                f"   Gemini geolocated: "
                f"{completed}/{len(pending)}"
            )

            save_checkpoint(
                data,
                (
                    f"primary batch "
                    f"{batch_number}/{total_batches}"
                ),
            )

    # --------------------------------------------------------
    # AI RESCUE: AI AGAIN, NOT LEXICAL RULES.
    # --------------------------------------------------------

    unresolved_payloads = []

    for event_id, event in event_by_id.items():
        if (
            event.get(
                "ai_geo_complete"
            )
            is True

            and

            event.get(
                "ai_geo_rescue_complete"
            )
            is not True

            and

            (
                event.get(
                    "location_precision"
                )
                ==
                "unlocated"

                or

                float(
                    event.get(
                        "location_confidence_score"
                    )
                    or
                    0.0
                )
                <
                0.55
            )

            and

            event_id in payload_by_id
        ):
            unresolved_payloads.append(
                payload_by_id[
                    event_id
                ]
            )

    if unresolved_payloads:
        print()
        print(
            f"Gemini rescue pass for "
            f"{len(unresolved_payloads)} "
            f"unlocated events..."
        )

        (
            rescue_results,
            rescue_attempted_ids,
        ) = rescue_unknown_events(
            unresolved_payloads
        )

        rescue_result_by_id = {
            str(
                result.get(
                    "event_id"
                )
                or
                ""
            ):
                result
            for result in rescue_results
            if result.get(
                "event_id"
            )
        }

        rescue_located = 0
        rescue_exhausted = 0

        for event_id in rescue_attempted_ids:
            if event_id not in event_by_id:
                continue

            event = event_by_id[
                event_id
            ]

            result = rescue_result_by_id.get(
                event_id
            )

            if (
                result is not None
                and
                resolve_country_code(
                    result
                )
            ):
                apply_ai_result(
                    event,
                    result,
                    fingerprints[
                        event_id
                    ],
                )

                mark_rescue_complete(
                    event,
                    "located",
                    result.get(
                        "reason"
                    ),
                    model=rescue_attempted_ids[
                        event_id
                    ],
                )

                rescue_located += 1
                continue

            # One automatic rescue has completed without a usable country.
            # Keep the event in events.json for lists/reports, but never send
            # it to Gemini rescue again during normal scheduled runs.
            if result is not None:
                reason = (
                    result.get(
                        "reason"
                    )
                    or
                    result.get(
                        "evidence"
                    )
                    or
                    "Gemini rescue could not infer a reliable country."
                )
            else:
                reason = (
                    "Gemini rescue completed but returned no usable "
                    "result for this event."
                )

            mark_rescue_complete(
                event,
                "unlocated_final",
                reason,
                model=rescue_attempted_ids[
                    event_id
                ],
            )

            event["location_precision"] = "unlocated"
            event["location_method"] = "ai_unlocated_final"
            event["excluded_from_map"] = True
            # A low-confidence primary point is not kept on an unlocated event.
            event.update(city=None, region=None, latitude=None, longitude=None)

            rescue_exhausted += 1

        if rescue_attempted_ids:
            print(
                f"   Rescue located: {rescue_located}"
            )
            print(
                f"   Rescue permanently unlocated: "
                f"{rescue_exhausted}"
            )

        save_checkpoint(
            data,
            "optional Gemini rescue pass (if billing verified)",
        )

    # --------------------------------------------------------
    # STORED-LOCATION REPAIRS: NO AI, EVERY RUN, SAVED BELOW.
    # After this run's answers, so they are checked the same way.
    # --------------------------------------------------------

    print()
    repair_stored_locations(
        data.get(
            "events",
            []
        )
    )

    # --------------------------------------------------------
    # SUMMARY
    # --------------------------------------------------------

    precision_counts = Counter(
        event.get(
            "location_precision",
            "unlocated",
        )
        for event in events
    )

    method_counts = Counter(
        event.get(
            "location_method",
            "unknown",
        )
        for event in events
    )

    rescue_status_counts = Counter(
        event.get(
            "ai_geo_rescue_status",
            "not_attempted",
        )
        for event in events
    )

    confidence_counts = Counter(
        event.get(
            "location_confidence",
            "low",
        )
        for event in events
    )

    mapped_total = (
        len(
            events
        )
        -
        precision_counts[
            "unlocated"
        ]
    )

    data[
        "geolocation"
    ] = {
        "method":
            "Gemini AI-first semantic geolocation",

        "version":
            AI_GEO_VERSION,

        "primary_model":
            GEMINI_MODEL,

        "rescue_model":
            GEMINI_RESCUE_MODEL,

        "rescue_models":
            GEMINI_RESCUE_MODELS,

        "rescue_enabled":
            GEMINI_RESCUE_BILLING_VERIFIED and bool(GEMINI_RESCUE_MODELS),

        "rescue_policy":
            "one_automatic_rescue_then_freeze_if_billing_verified",

        "rescue_unlocated_final":
            rescue_status_counts.get(
                "unlocated_final",
                0,
            ),

        "ai_for_every_event":
            True,

        "cached_events":
            cached_count,

        "ai_processed_this_run":
            completed,

        "ai_pending_at_start":
            len(
                pending
            ),

        "city":
            precision_counts[
                "city"
            ],

        "region":
            precision_counts[
                "region"
            ],

        "country_capital":
            precision_counts[
                "country_capital"
            ],

        "unlocated":
            precision_counts[
                "unlocated"
            ],

        "mapped_total":
            mapped_total,

        "high_confidence":
            confidence_counts[
                "high"
            ],

        "medium_confidence":
            confidence_counts[
                "medium"
            ],

        "low_confidence":
            confidence_counts[
                "low"
            ],

        "methods":
            dict(
                method_counts
            ),
    }

    save_checkpoint(data, "geolocation complete")

    print()
    print("=" * 72)
    print("GEMINI GEOLOCATION COMPLETE")
    print("=" * 72)
    print(
        f"City:              "
        f"{precision_counts['city']}"
    )
    print(
        f"Region:            "
        f"{precision_counts['region']}"
    )
    print(
        f"Country → capital: "
        f"{precision_counts['country_capital']}"
    )
    print(
        f"Unlocated:         "
        f"{precision_counts['unlocated']}"
    )
    print(
        f"Rescue exhausted:  "
        f"{rescue_status_counts.get('unlocated_final', 0)}"
    )
    print(
        f"Mapped total:      "
        f"{mapped_total}/{len(events)}"
    )
    print(
        f"Gemini cached:         "
        f"{cached_count}"
    )
    print(
        f"Gemini processed:      "
        f"{len(pending)}"
    )
    print("=" * 72)


if __name__ == "__main__":
    main()
