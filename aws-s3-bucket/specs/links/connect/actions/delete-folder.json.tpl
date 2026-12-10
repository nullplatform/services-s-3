{
  "name": "Delete folder",
  "slug": "delete-folder",
  "type": "custom",
  "annotations": {},
  "retryable": false,
  "parallelize": true,
  "parameters": {
    "schema": {
      "type": "object",
      "$schema": "http://json-schema.org/draft-07/schema#",
      "required": [
        "prefix"
      ],
      "uiSchema": {
        "type": "VerticalLayout",
        "elements": [
          {
            "type": "Control",
            "scope": "#/properties/prefix"
          }
        ]
      },
      "properties": {
        "prefix": {
          "type": "string",
          "title": "Folder",
          "minLength": 2,
          "maxLength": 1024,
          "description": "Relative folder prefix ending in a slash, inside the link's path prefix and not the path prefix itself. Every object under it, at any depth, is deleted; a folder with more than 1000 objects is refused.",
          "pattern": "^[^/].*/$"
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
        "prefix": {
          "type": "string",
          "title": "Folder"
        },
        "status": {
          "type": "string",
          "title": "Status",
          "enum": [
            "deleted",
            "failed"
          ]
        },
        "deleted": {
          "type": "integer",
          "title": "Deleted",
          "minimum": 0,
          "description": "How many objects S3 deleted (the folder's own marker included). Set once S3 was asked to delete."
        },
        "failed": {
          "type": "integer",
          "title": "Not deleted",
          "minimum": 0,
          "description": "How many objects S3 could not delete; the message names S3's codes."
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
          "description": "Set when the delete failed or was refused: the worker's code (TOO_MANY_OBJECTS, ROOT_NOT_ALLOWED, NOT_ALL_DELETED, ...); the message says what happened.",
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
