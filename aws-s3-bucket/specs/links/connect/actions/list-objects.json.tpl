{
  "name": "List objects",
  "slug": "list-objects",
  "type": "custom",
  "annotations": {
    "execution": "ephemeral",
    "timeout_ms": 20000
  },
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/prefix"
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
        "token": {
          "type": "string",
          "title": "Continuation token",
          "maxLength": 2048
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
    "schema": {},
    "values": {}
  }
}
