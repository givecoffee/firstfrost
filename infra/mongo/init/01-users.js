// Runs once, in mongosh as the root user, the first time the data volume is created.
// Least-privilege users, defined in the admin database (connect with authSource=admin):
//   ff_migrator  creates the journals collection, its validator and its indexes
//   ff_app       what the API logs in as: find, insert, update and remove on journals only.
//                No readWrite, because readWrite would also let it drop the collection.
// Passwords come from Docker secrets (files), never from environment variables.
// FF_CREATE_TEST_DB=true (compose.dev.yaml only) adds firstfrost_test with the same setup.
const fs = require('fs')

function readSecret(name) {
  const value = fs.readFileSync(`/run/secrets/${name}`, 'utf8').trim()
  if (!value) throw new Error(`01-users.js: /run/secrets/${name} is empty`)
  return value
}

const databases = ['firstfrost']
if (process.env.FF_CREATE_TEST_DB === 'true') databases.push('firstfrost_test')

const admin = db.getSiblingDB('admin')

admin.createRole({
  role: 'ff_journal_rw',
  privileges: databases.map((name) => ({
    resource: { db: name, collection: 'journals' },
    actions: ['find', 'insert', 'update', 'remove'],
  })),
  roles: [],
})

admin.createUser({
  user: 'ff_migrator',
  pwd: readSecret('mongo_migrator_password'),
  roles: databases.flatMap((name) => [
    { role: 'dbAdmin', db: name },
    { role: 'readWrite', db: name },
  ]),
})

admin.createUser({
  user: 'ff_app',
  pwd: readSecret('mongo_app_password'),
  roles: [{ role: 'ff_journal_rw', db: 'admin' }],
})

print(`01-users.js: ff_migrator and ff_app created for ${databases.join(', ')}`)
