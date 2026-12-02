{
  "name": "Delete object",
  "slug": "delete-object",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "key"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/key"
          }
        ]
      },
      "properties": {
        "key": {
          "type": "string",
          "title": "Key",
          "minLength": 1,
          "maxLength": 1024,
          "description": "Relative object key (no leading or trailing slash), inside the link's path prefix.",
          "pattern": "^[^/].*[^/]$|^[^/]$"
        }
      },
      "additionalProperties": false
    },
    "values": {}
  },
  "results": {
    "schema": {
      "type": "object",
      "required": [],
      "properties": {
        "key": {
          "type": "string",
          "title": "Key"
        },
        "status": {
          "type": "string",
          "title": "Status",
          "enum": [
            "deleted",
            "failed"
          ]
        },
        "message": {
          "type": "string",
          "title": "Message"
        },
        "claim": {
          "type": "string",
          "title": "Claim",
          "description": "The worker run that took the action (a random id): only the run whose claim is still stored reports its result."
        },
        "error": {
          "type": "object",
          "title": "Error",
          "description": "Set when the delete failed: the worker's code (the message says what happened).",
          "required": [
            "code"
          ],
          "additionalProperties": false,
          "properties": {
            "code": {
              "type": "string"
            }
          }
        }
      },
      "additionalProperties": false
    },
    "values": {}
  }
}
