// Generated from config/site.json and config/sites.json by scripts/make-icons.js
export const siteConfig = {
  "site": {
    "name": "Giles Volvo Cars Lafayette",
    "baseUrl": "https://www.gilesvolvocars.com",
    "hosts": ["www.gilesvolvocars.com", "gilesvolvocars.com"],
    "contactEmail": "inventory-watcher@example.com"
  },
  "crawl": {
    "userAgentToken": "GilesInventoryWatcher",
    "userAgentTemplate": "GilesInventoryWatcher/1.0 (+{url}; public inventory monitor; contact: {email})",
    "minDelayMs": 1000,
    "jitterMs": 400,
    "timeoutMs": 30000,
    "maxAttempts": 3,
    "retryBackoffMs": [5000, 20000],
    "rateLimitBackoffMs": 45000,
    "maxRateLimitRetries": 4,
    "allowedPathPrefixes": ["/all-inventory/", "/new-inventory/", "/used-inventory/"],
    "hardDenyPathPrefixes": [
      "/api/",
      "/apis/",
      "/pixall/",
      "/lead-form",
      "/ask-a-question-form",
      "/trade-in-form",
      "/contact-form",
      "/reserve-it-now",
      "/finance",
      "/credit",
      "/mycars/",
      "/inventory-detail/",
      "/specials/"
    ],
    "robots": {
      "path": "/robots.txt",
      "cacheMinutes": 720,
      "enforce": true,
      "fallbackAllow": true
    },
    "sources": [
      {
        "id": "all",
        "label": "All inventory",
        "startUrl": "https://www.gilesvolvocars.com/all-inventory/index.htm",
        "expectedCount": 104
      },
      {
        "id": "new",
        "label": "New inventory",
        "startUrl": "https://www.gilesvolvocars.com/new-inventory/index.htm",
        "expectedCount": 54,
        "subsetOf": "all"
      }
    ],
    "expectedCountTolerance": 0.15,
    "pagination": {
      "param": "start",
      "pageSizeFallback": 24,
      "nextCandidates": ["link[rel=\"next\"]", "a[rel=\"next\"]", "a[href*=\"start=\"]"],
      "maxPagesPerSource": 12,
      "pageRetries": 2,
      "pageRetryDelayMs": 1500,
      "stopOnRepeatedPage": true
    },
    "raw": {
      "dir": "data/raw",
      "retentionDays": 7
    }
  },
  "extraction": {
    "order": ["embedded", "jsonld", "dataAttributes", "dom"],
    "titleParse": {
      "conditionPrefixes": ["Certified Pre-Owned", "Pre-Owned", "Certified", "Used", "New"]
    },
    "pageInfoText": {
      "selectors": [".results-count", ".inventory-count", "[data-results-count]"],
      "regex": "([\\d,]+)\\s+(?:vehicles|results|matches)"
    },
    "embedded": {
      "scriptSelector": "script:not([src])",
      "markers": [
        {
          "name": "ddc-inventory-data",
          "scriptContains": "ws-inv-data",
          "assignmentContains": "['inventory-data-bus2']",
          "arrayPath": "WIS.inventory",
          "pageInfoPath": "WIS.pageInfo",
          "totalCountPath": "WIS.pageInfo.totalCount",
          "pageStartPath": "WIS.pageInfo.pageStart",
          "pageSizePath": "WIS.pageInfo.pageSize"
        }
      ],
      "fields": {
        "vin": ["vin"],
        "stock": ["stockNumber"],
        "year": ["year"],
        "make": ["make"],
        "model": ["model"],
        "trim": ["trim"],
        "title": ["title"],
        "bodyStyle": ["bodyStyle"],
        "detailUrl": ["link"],
        "condition": ["condition"],
        "statusRaw": ["status"],
        "mileage": ["mileage", "odometer", "miles"],
        "imageUrl": ["images.0.uri"]
      },
      "listLookups": [
        {
          "name": "attributes",
          "path": "attributes",
          "nameKey": "name",
          "valueKey": "value",
          "keys": {
            "driveline": ["normalDriveLine", "driveLine"],
            "exteriorColor": ["exteriorColor"],
            "interiorColor": ["interiorColor"],
            "stock": ["stockNumber"],
            "mileage": ["mileage", "odometer"]
          }
        },
        {
          "name": "trackingAttributes",
          "path": "trackingAttributes",
          "nameKey": "name",
          "valueKey": "value",
          "keys": {
            "driveline": ["driveLine", "normalDriveLine"],
            "exteriorColor": ["exteriorColor"],
            "interiorColor": ["interiorColor"],
            "mileage": ["mileage", "odometer"],
            "stock": ["stockNumber"]
          }
        }
      ],
      "price": {
        "listPath": "pricing.dprice",
        "valueKey": "value",
        "labelKey": "label",
        "typeKey": "type",
        "typeClassKey": "typeClass",
        "displayLabelMatches": [
          "Internet Price",
          "Giles Price",
          "Sale Price",
          "Your Price",
          "Final Price",
          "Asking Price",
          "Price"
        ],
        "displayTypeMatches": ["TOTAL"],
        "msrpLabelMatches": ["MSRP", "Total MSRP", "Base MSRP", "List Price", "Original Price", "Sticker Price", "Retail Price"],
        "savingsLabelMatches": ["Savings", "You Save", "Dealer Discount", "Discount", "Price Reduction"],
        "fallbackPricePaths": ["pricing.retailPrice", "trackingPricing.internetPrice", "trackingPricing.askingPrice"],
        "fallbackMsrpPaths": ["pricing.msrp", "msrp", "pricing.retailPrice", "trackingPricing.msrp"]
      }
    },
    "jsonld": {
      "scriptSelector": "script[type=\"application/ld+json\"]",
      "itemPaths": ["about.offers.itemOffered", "itemListElement"],
      "scanForVehicleObjects": true,
      "fields": {
        "vin": ["vehicleIdentificationNumber"],
        "stock": ["sku"],
        "year": ["vehicleModelDate"],
        "make": ["brand.name", "manufacturer.name"],
        "model": ["model"],
        "title": ["name"],
        "bodyStyle": ["bodyType"],
        "detailUrl": ["url", "offers.url"],
        "exteriorColor": ["color"],
        "interiorColor": ["vehicleInteriorColor"],
        "mileage": ["mileageFromOdometer.value", "mileageFromOdometer"],
        "price": ["offers.price"],
        "msrp": ["offers.highPrice"],
        "availability": ["offers.availability"],
        "driveRaw": ["driveWheelConfiguration"],
        "condition": ["itemCondition"]
      },
      "driveMap": {
        "AllWheelDriveConfiguration": "AWD",
        "FrontWheelDriveConfiguration": "FWD",
        "RearWheelDriveConfiguration": "RWD",
        "FourWheelDriveConfiguration": "4WD"
      },
      "conditionMap": {
        "NewCondition": "New",
        "UsedCondition": "Used",
        "CertifiedRefurbishedCondition": "Certified",
        "DamagedCondition": "Used"
      }
    },
    "dataAttributes": {
      "cardSelectors": [
        ".vehicle-card[data-vin]",
        "[data-vehicle-vin]",
        "[data-vin][data-vehicle-id]",
        "li.item[data-vin]"
      ],
      "vinAttrs": ["data-vin", "data-vehicle-vin"],
      "jsonAttr": "data-vehicle",
      "jsonFields": {
        "vin": ["vin"],
        "stock": ["stock", "stockNumber"],
        "year": ["year"],
        "make": ["make"],
        "model": ["model"],
        "trim": ["trim"],
        "title": ["title", "name"],
        "bodyStyle": ["bodyStyle"],
        "driveline": ["driveline", "driveLine"],
        "exteriorColor": ["exteriorColor"],
        "interiorColor": ["interiorColor"],
        "mileage": ["mileage", "odometer"],
        "price": ["price", "internetPrice"],
        "msrp": ["msrp"],
        "savings": ["savings"],
        "status": ["status", "vehicleStatus"],
        "detailUrl": ["url", "link"],
        "imageUrl": ["image", "imageUrl"]
      },
      "attributes": {
        "stock": ["data-stock", "data-stock-number"],
        "year": ["data-year"],
        "make": ["data-make"],
        "model": ["data-model"],
        "trim": ["data-trim"],
        "bodyStyle": ["data-body-style"],
        "driveline": ["data-driveline", "data-drive-line"],
        "exteriorColor": ["data-exterior-color"],
        "interiorColor": ["data-interior-color"],
        "mileage": ["data-mileage", "data-odometer"],
        "price": ["data-price", "data-internet-price"],
        "msrp": ["data-msrp"],
        "savings": ["data-savings"],
        "status": ["data-status", "data-vehicle-status"],
        "detailUrl": ["data-href", "data-url"]
      },
      "titleSelectors": [".vehicle-card-title", ".hproduct .fn", "h2", "h3"],
      "linkSelectors": ["a[href]"],
      "imageSelectors": ["img"]
    },
    "dom": {
      "cardSelectors": [".vehicle-card", "li.item.hproduct", ".inventory-list-item"],
      "statusPatterns": [
        { "status": "In Transit", "regex": "\\bIn\\s+Transit\\b" },
        { "status": "On The Lot", "regex": "\\bOn\\s+The\\s+Lot\\b" }
      ],
      "vin": {
        "selectors": ["[data-vin]", ".vin", ".vehicle-identification-number"],
        "attrs": ["data-vin"],
        "regex": "\\b([A-HJ-NPR-Z0-9]{17})\\b"
      },
      "fields": {
        "title": {
          "selectors": [".vehicle-card-title", ".hproduct .fn", "h2", "h3"]
        },
        "stock": {
          "selectors": [".stock-number", ".stock", "[data-stock]"],
          "attrs": ["data-stock"],
          "regex": "(?i)stock\\s*#?\\s*([A-Za-z0-9-]+)"
        },
        "year": { "selectors": [".year"], "regex": "\\b(19|20)\\d{2}\\b" },
        "trim": { "selectors": [".trim"] },
        "bodyStyle": { "selectors": [".body-style", ".vehicle-body-style"] },
        "driveline": { "selectors": [".driveline", ".drive-line"] },
        "exteriorColor": { "selectors": [".exterior-color", ".color-exterior"] },
        "interiorColor": { "selectors": [".interior-color", ".color-interior"] },
        "mileage": {
          "selectors": [".mileage", ".odometer"],
          "regex": "([\\d,]+)\\s*(?:mi|miles)"
        },
        "price": {
          "selectors": [".vehicle-card-price", ".price", ".internet-price"],
          "regex": "\\$\\s*([\\d,]+)"
        },
        "msrp": {
          "selectors": [".msrp", ".sticker-price"],
          "regex": "\\$\\s*([\\d,]+)"
        },
        "savings": {
          "selectors": [".savings", ".discount", ".you-save"],
          "regex": "\\$\\s*([\\d,]+)"
        },
        "status": { "selectors": [".vehicle-status", ".status"] }
      },
      "link": { "selectors": ["a[href]"], "attrs": ["href"] },
      "image": { "selectors": ["img"], "attrs": ["src", "data-src"] }
    }
  },
  "changes": {
    "removalMissedPolls": 1,
    "minPriceChange": 50,
    "minMileageChange": 1,
    "breakerMinFraction": 0.7,
    "baselineOnFirstPoll": true,
    "vinPattern": "^[A-HJ-NPR-Z0-9]{17}$",
    "statusLabels": {
      "live": "On The Lot",
      "in_transit": "In Transit",
      "in-transit": "In Transit",
      "in transit": "In Transit",
      "on the lot": "On The Lot",
      "on_the_lot": "On The Lot",
      "instock": "On The Lot",
      "preorder": "In Transit",
      "limitedavailability": "In Transit",
      "backorder": "In Transit",
      "soldout": "Removed"
    }
  },
  "schedule": {
    "intervalMinutes": 20,
    "jitterMinutes": 2,
    "retryBackoffMinutes": [2, 5, 10],
    "runOnStart": true,
    "pruneEveryHours": 24,
    "pruneOnStart": true
  },
  "server": {
    "host": "127.0.0.1",
    "port": 4319
  },
  "storage": {
    "dbPath": "data/watcher.sqlite",
    "rawRetentionDays": 7,
    "snapshotRetentionDays": 60
  }
};
export const siteRegistry = {
  "defaultSiteId": "giles",
  "sites": [
    {
      "id": "giles",
      "label": "Giles Volvo Cars Lafayette",
      "shortLabel": "Giles",
      "role": "home",
      "baseUrl": "https://www.gilesvolvocars.com",
      "method": "crawl",
      "status": "live",
      "newSourceIds": ["new"],
      "allowanceDeduction": 0
    },
    {
      "id": "baton-rouge",
      "label": "Volvo Cars Baton Rouge",
      "shortLabel": "Baton Rouge",
      "role": "competitor",
      "baseUrl": "https://www.volvocarsbatonrouge.com",
      "method": "capture",
      "status": "blocked",
      "newSourceIds": [],
      "allowanceDeduction": 1500,
      "loanerUrl": "https://www.volvocarsbatonrouge.com/inventory/used/volvo?bodyType=loaner",
      "note": "Akamai answers 403 to datacenter IPs, so this store is collected by browser capture rather than a server-side crawl."
    },
    {
      "id": "bergeron",
      "label": "Bergeron Volvo Cars",
      "shortLabel": "Bergeron",
      "role": "competitor",
      "baseUrl": "https://www.bergeronvolvocars.com",
      "method": "capture",
      "status": "blocked",
      "newSourceIds": [],
      "allowanceDeduction": 1500,
      "loanerUrl": "https://www.bergeronvolvocars.com/used-inventory/index.htm?account=bergeronvolvovcna&status=Loaner",
      "note": "Akamai answers 429 to datacenter IPs, so this store is collected by browser capture rather than a server-side crawl."
    }
  ]
};
