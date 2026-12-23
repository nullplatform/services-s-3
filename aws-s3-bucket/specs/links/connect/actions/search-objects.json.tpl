{
  "name": "Search objects",
  "slug": "search-objects",
  "type": "custom",
  "annotations": {
    "execution": "sync",
    "persist_result": false,
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "query"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/prefix"
          },
          {
            "type": "Control",
            "scope": "#/properties/query"
          },
          {
            "type": "Control",
            "scope": "#/properties/token"
          },
          {
            "type": "Control",
            "scope": "#/properties/limit"
          }
        ]
      },
      "properties": {
        "prefix": {
          "type": "string",
          "title": "Prefix",
          "maxLength": 1024,
          "description": "Relative folder prefix, inside the link's path prefix. Absent: the link's root.",
          "pattern": "^[^/]"
        },
        "query": {
          "type": "string",
          "title": "Query",
          "minLength": 1,
          "maxLength": 128
        },
        "token": {
          "type": "string",
          "title": "Resume after key",
          "maxLength": 1024
        },
        "limit": {
          "type": "integer",
          "title": "Limit",
          "minimum": 1,
          "maximum": 1000
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [
        "sealed"
      ],
      "additionalProperties": false,
      "properties": {
        "sealed": {
          "type": "object",
          "title": "Sealed result",
          "description": "The result (or the error, with its details) encrypted to the reply_key of the browser tab that asked: X25519 + HKDF-SHA256 + AES-256-GCM, v1. Only that tab can open it.",
          "required": [
            "v",
            "epk",
            "iv",
            "ct"
          ],
          "additionalProperties": false,
          "properties": {
            "v": {
              "type": "integer",
              "const": 1
            },
            "epk": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{43}$"
            },
            "iv": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]{16}$"
            },
            "ct": {
              "type": "string",
              "pattern": "^[A-Za-z0-9_-]+$"
            }
          }
        }
      }
    },
    "values": {}
  }
}
