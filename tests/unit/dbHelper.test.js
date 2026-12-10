const { expect } = require('chai');
const config = require('config');
const { ObjectId, MongoClient } = require('mongodb');
const sinon = require('sinon');
const apicache = require('apicache');

const dbHelper = require('../../ZelBack/src/services/dbHelper');
const { requireMongo, releaseMongo } = require('./dbTestHelper');
const { REGISTRY_CACHE_GROUP } = require('../../ZelBack/src/services/utils/registryCache');

const mongoUrl = `mongodb://${config.database.url}:${config.database.port}/`;

const testInsert = [{
  _id: new ObjectId('5f99562a09aef91cd19fbb93'),
  name: 'App1',
  description: 'Test',
  owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
}, {
  _id: new ObjectId('5fa25bf73ba9312a4d83712d'),
  name: 'App1',
  description: 'Test',
  owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6d',
}, {
  _id: new ObjectId('5fb48e724b82682e2bd22269'),
  name: 'App2',
  description: 'Test3',
  owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6h',
}, {
  _id: new ObjectId('5fec239ec4ef4d416e70ac61'),
  name: 'App3',
  description: 'Test3',
  owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6w',
}];

describe('dbHelper tests', () => {
  after(releaseMongo);

  before(requireMongo);

  describe('connectMongoDb tests', async () => {
    it('should default to config url when called without params', async () => {
      await dbHelper.initiateDB();

      const dbConnection = await dbHelper.connectMongoDb();

      try {
        expect(dbConnection.s.url).to.equal(mongoUrl);
      } finally {
        await dbConnection.close();
      }
    });
  });

  describe('databaseConnection tests', () => {
    beforeEach(async () => {
      await dbHelper.closeDbConnection();
    });
    it('should default to null if no connection was established', () => {
      expect(dbHelper.databaseConnection()).to.be.null;
    });

    it('should return a db connection if established', async () => {
      await dbHelper.initiateDB();

      const dbConnection = dbHelper.databaseConnection();

      expect(dbConnection).to.not.be.null;
      expect(dbConnection.s.url).to.equal(mongoUrl);
    });
  });

  describe('getMongoDbVersion tests', () => {
    it('should return null when no connection is established', async () => {
      await dbHelper.closeDbConnection();

      expect(await dbHelper.getMongoDbVersion()).to.be.null;
    });

    it('should return the connected server version string', async () => {
      await dbHelper.initiateDB();

      const version = await dbHelper.getMongoDbVersion();

      expect(version).to.be.a('string');
      expect(version).to.match(/^\d+\.\d+\.\d+/);
    });
  });

  describe('distinctDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.local.database);
      collection = config.database.local.collections.loggedUsers;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should return proper distinct values from database without a filter', async () => {
      const expectedDistinctValues = ['Test', 'Test3'];

      const distinctResults = await dbHelper.distinctDatabase(database, collection, 'description');

      expect(distinctResults).to.eql(expectedDistinctValues);
    });

    it('should return proper distinct values from database with a filter', async () => {
      const expectedDistinctValues = ['Test'];
      const filter = { name: 'App1' };

      const distinctResults = await dbHelper.distinctDatabase(database, collection, 'description', filter);

      expect(distinctResults).to.eql(expectedDistinctValues);
    });

    it('should return no values when the field name is wrong', async () => {
      const distinctResults = await dbHelper.distinctDatabase(database, collection, 'test');

      expect(distinctResults).to.be.empty;
    });
  });

  describe('countInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('counts the documents a query matches', async () => {
      expect(await dbHelper.countInDatabase(database, collection, {})).to.equal(4);
      expect(await dbHelper.countInDatabase(database, collection, { name: 'App1' })).to.equal(2);
    });

    it('counts from the index it is given', async () => {
      expect(await dbHelper.countInDatabase(database, collection, {}, { hint: { _id: 1 } })).to.equal(4);
    });

    it('passes its options to Mongo, which refuses a hint naming no index', async () => {
      let error;
      try {
        await dbHelper.countInDatabase(database, collection, {}, { hint: { noSuchField: 1 } });
      } catch (e) {
        error = e;
      }
      expect(error, 'a hint naming no index was not passed to Mongo').to.be.an('error');
    });
  });

  describe('findInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should return proper array of documents from database', async () => {
      const query = { name: 'App1' };
      const expectedResult = [
        {
          _id: new ObjectId('5f99562a09aef91cd19fbb93'),
          name: 'App1',
          description: 'Test',
          owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
        },
        {
          _id: new ObjectId('5fa25bf73ba9312a4d83712d'),
          name: 'App1',
          description: 'Test',
          owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6d',
        },
      ];

      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(findInDatabaseResult).to.eql(expectedResult);
    });

    it('should return proper array of documents from database with a projection', async () => {
      const query = { name: 'App1' };
      const queryProjection = {
        projection: {
          _id: 0,
          name: 1,
          owner: 1,
        },
      };
      const expectedResult = [
        {
          name: 'App1',
          owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
        },
        {
          name: 'App1',
          owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6d',
        },
      ];

      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query, queryProjection);

      expect(findInDatabaseResult).to.eql(expectedResult);
    });

    it('should return no values when the field name is wrong', async () => {
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, { name: 'test' });

      expect(findInDatabaseResult).to.be.empty;
    });
  });

  describe('findOneinDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should return results based on the query without projection', async () => {
      const query = { name: 'App1' };
      const expectedResult = {
        _id: new ObjectId('5f99562a09aef91cd19fbb93'),
        name: 'App1',
        description: 'Test',
        owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
      };

      const findOneInDatabaseResult = await dbHelper.findOneInDatabase(database, collection, query);

      expect(findOneInDatabaseResult).to.eql(expectedResult);
    });

    it('should return results based on the query with projection', async () => {
      const query = { name: 'App1' };
      const queryProjection = {
        projection: {
          _id: 0,
          name: 1,
          owner: 1,
        },
      };
      const expectedResult = {
        name: 'App1',
        owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
      };

      const findOneInDatabaseResult = await dbHelper.findOneInDatabase(database, collection, query, queryProjection);

      expect(findOneInDatabaseResult).to.eql(expectedResult);
    });

    it('should return empty if query yields no results', async () => {
      const query = { name: 'Test1234' };

      const findOneInDatabaseResult = await dbHelper.findOneInDatabase(database, collection, query);

      expect(findOneInDatabaseResult).to.be.null;
    });
  });

  describe('findOneAndUpdateInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should find and update the document based on query and updateExpression', async () => {
      const query = { _id: new ObjectId('5f99562a09aef91cd19fbb93') };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };
      const expectedResult = {
        _id: new ObjectId('5f99562a09aef91cd19fbb93'),
        name: 'App1',
        description: 'New Description',
        owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a',
      };

      const findOneAndUpdateInDatabaseResponse = await dbHelper.findOneAndUpdateInDatabase(database, collection, query, updateExpression);
      const findOneInDatabaseResult = await dbHelper.findOneInDatabase(database, collection, query);

      expect(findOneAndUpdateInDatabaseResponse).to.not.be.null;
      expect(findOneInDatabaseResult).to.eql(expectedResult);
    });

    it('should find and update the document and return the new document', async () => {
      const query = { _id: new ObjectId('5f99562a09aef91cd19fbb93') };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };
      const options = { returnDocument: 'after' };
      const expectedResult = {
        _id: new ObjectId('5f99562a09aef91cd19fbb93'),
        name: 'App1',
        description: 'New Description',
        owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a',
      };

      const findOneAndUpdateInDatabaseResponse = await dbHelper.findOneAndUpdateInDatabase(database, collection, query, updateExpression, options);

      expect(findOneAndUpdateInDatabaseResponse).to.not.be.null;
      expect(findOneAndUpdateInDatabaseResponse).to.eql(expectedResult);
    });

    it('should return null if the document does not exist', async () => {
      const query = { _id: new ObjectId('5f91562a011ef91cd19fbb93') };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };

      const findOneAndUpdateInDatabaseResponse = await dbHelper.findOneAndUpdateInDatabase(database, collection, query, updateExpression);

      expect(findOneAndUpdateInDatabaseResponse).to.be.null;
    });
  });

  describe('insertOneToDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should insert object into database if called properly', async () => {
      const documentToInsert = {
        _id: new ObjectId('4f99562a09aef92cd1afbe93'),
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      };
      const query = { _id: new ObjectId('4f99562a09aef92cd1afbe93') };

      const insertOneResponse = await dbHelper.insertOneToDatabase(database, collection, documentToInsert);
      const getOneFromDatabase = await dbHelper.findOneInDatabase(database, collection, query);

      expect(insertOneResponse.acknowledged).to.be.true;
      // eslint-disable-next-line no-underscore-dangle
      expect(insertOneResponse.insertedId).to.be.eql(documentToInsert._id);
      expect(getOneFromDatabase).to.eql(documentToInsert);
    });

    it('should return undefined if the key already exists', async () => {
      const documentToInsert = {
        _id: new ObjectId('5fa25bf73ba9312a4d83712d'),
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      };

      expect(await dbHelper.insertOneToDatabase(database, collection, documentToInsert)).to.be.undefined;
    });
  });

  describe('insertManyToDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should insert documents into database if called properly', async () => {
      const documentsToInsert = [{
        _id: new ObjectId('4f99562a09aef92cd1afbe93'),
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      }, {
        _id: new ObjectId('4f89562a09aef92cd1afbe96'),
        name: 'App5',
        description: 'Test4',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLsoKNSi6e',
      }, {
        _id: new ObjectId('4f79562a09aef92cd1afbe97'),
        name: 'App5',
        description: 'Test5',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdzKNSi3e',
      }];
      const query = { name: 'App5' };

      const insertManyToDatabaseResponse = await dbHelper.insertManyToDatabase(database, collection, documentsToInsert);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(insertManyToDatabaseResponse.acknowledged).to.be.true;
      expect(insertManyToDatabaseResponse.insertedCount).to.equal(3);
      // eslint-disable-next-line no-underscore-dangle
      expect(findInDatabaseResult).to.eql(documentsToInsert);
    });

    it('should not insert any of docs if one of them has duplicate ID if ordered option is set to true', async () => {
      const options = { ordered: true }; // If true, when an insert fails, don't execute the remaining writes. If false, continue with remaining inserts when one fails.
      const documentsToInsert = [{
        _id: new ObjectId('5f99562a09aef91cd19fbb93'), // duplicate ID
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      }, {
        _id: new ObjectId('4f89562a09aef92cd1afbe96'),
        name: 'App5',
        description: 'Test4',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLsoKNSi6e',
      }, {
        _id: new ObjectId('4f79562a09aef92cd1afbe97'),
        name: 'App5',
        description: 'Test5',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdzKNSi3e',
      }];

      const query = { name: 'App5' };

      await dbHelper.insertManyToDatabase(database, collection, documentsToInsert, options);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      // eslint-disable-next-line no-underscore-dangle
      expect(findInDatabaseResult).to.be.empty;
    });

    it('should insert docs, except for the one that had duplicate ID', async () => {
      const options = { ordered: false }; // If true, when an insert fails, don't execute the remaining writes. If false, continue with remaining inserts when one fails.
      const documentsToInsert = [{
        _id: new ObjectId('5f99562a09aef91cd19fbb93'), // duplicate ID
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      }, {
        _id: new ObjectId('4f89562a09aef92cd1afbe96'),
        name: 'App5',
        description: 'Test4',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLsoKNSi6e',
      }, {
        _id: new ObjectId('4f79562a09aef92cd1afbe97'),
        name: 'App5',
        description: 'Test5',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdzKNSi3e',
      }];
      const expectedResult = [{
        _id: new ObjectId('4f89562a09aef92cd1afbe96'),
        name: 'App5',
        description: 'Test4',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLsoKNSi6e',
      }, {
        _id: new ObjectId('4f79562a09aef92cd1afbe97'),
        name: 'App5',
        description: 'Test5',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdzKNSi3e',
      }];

      const query = { name: 'App5' };

      await dbHelper.insertManyToDatabase(database, collection, documentsToInsert, options);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      // eslint-disable-next-line no-underscore-dangle
      expect(findInDatabaseResult).to.eql(expectedResult);
    });

    it('should return undefined if there are duplicate keys', async () => {
      const documentsToInsert = [{
        _id: new ObjectId('4f99562a09aef92cd1afbe93'),
        name: 'App5',
        description: 'Test3',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLdoKNSi9e',
      }, {
        _id: new ObjectId('4f99562a09aef92cd1afbe93'),
        name: 'App5',
        description: 'Test4',
        owner: '1SZe3AUYQC4aT5Y0LhgEcH2nLLsoKNSi6e',
      }];

      expect(await dbHelper.insertManyToDatabase(database, collection, documentsToInsert)).to.be.undefined;
    });
  });

  describe('updateOneInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should update the document based on query and updateExpression', async () => {
      const query = { _id: new ObjectId('5f99562a09aef91cd19fbb93') };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };
      const expectedResult = {
        _id: new ObjectId('5f99562a09aef91cd19fbb93'),
        name: 'App1',
        description: 'New Description',
        owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a',
      };

      const updateOneInDatabaseResponse = await dbHelper.updateOneInDatabase(database, collection, query, updateExpression);
      const findOneInDatabaseResult = await dbHelper.findOneInDatabase(database, collection, query);

      expect(updateOneInDatabaseResponse.modifiedCount).to.eql(1);
      expect(updateOneInDatabaseResponse.matchedCount).to.eql(1);
      expect(updateOneInDatabaseResponse.acknowledged).to.eql(true);
      expect(findOneInDatabaseResult).to.eql(expectedResult);
    });

    it('should return null if the document does not exist', async () => {
      const query = { _id: new ObjectId('5f91562a011ef91cd19fbb93') };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };

      const updateOneInDatabaseResponse = await dbHelper.updateOneInDatabase(database, collection, query, updateExpression);

      expect(updateOneInDatabaseResponse.modifiedCount).to.eql(0);
      expect(updateOneInDatabaseResponse.matchedCount).to.eql(0);
      expect(updateOneInDatabaseResponse.acknowledged).to.eql(true);
    });
  });

  describe('updateInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should update multiple documents based on query and updateExpression', async () => {
      const query = { name: 'App1' };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };
      const expectedResult = [
        {
          _id: new ObjectId('5f99562a09aef91cd19fbb93'),
          name: 'App1',
          description: 'New Description',
          owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a',
        },
        {
          _id: new ObjectId('5fa25bf73ba9312a4d83712d'),
          name: 'App1',
          description: 'New Description',
          owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a',
        },
      ];

      const updateInDatabaseResponse = await dbHelper.updateInDatabase(database, collection, query, updateExpression);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(updateInDatabaseResponse.modifiedCount).to.eql(2);
      expect(updateInDatabaseResponse.matchedCount).to.eql(2);
      expect(updateInDatabaseResponse.acknowledged).to.eql(true);
      expect(findInDatabaseResult).to.eql(expectedResult);
    });

    it('should update nothing if query was wrong', async () => {
      const query = { name: 'Test 123' };
      const updateExpression = { $set: { description: 'New Description', owner: '1SZe3AUYQC4aT5YWLhgEcH1nLLdoKNSi9a' } };

      const updateInDatabaseResponse = await dbHelper.updateInDatabase(database, collection, query, updateExpression);

      expect(updateInDatabaseResponse.modifiedCount).to.eql(0);
      expect(updateInDatabaseResponse.matchedCount).to.eql(0);
      expect(updateInDatabaseResponse.acknowledged).to.eql(true);
    });
  });

  describe('findOneAndDeleteInDatabase tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should delete a document and return it', async () => {
      const query = { _id: new ObjectId('5f99562a09aef91cd19fbb93') };
      const expectedResult = {
        _id: new ObjectId('5f99562a09aef91cd19fbb93'),
        name: 'App1',
        description: 'Test',
        owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
      };

      const findOneAndDeleteInDatabaseResponse = await dbHelper.findOneAndDeleteInDatabase(database, collection, query);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(findOneAndDeleteInDatabaseResponse).to.not.be.null;
      expect(findOneAndDeleteInDatabaseResponse).to.eql(expectedResult);
      expect(findInDatabaseResult).to.be.empty;
    });

    it('should delete a document and return it according to projection', async () => {
      const query = { _id: new ObjectId('5f99562a09aef91cd19fbb93') };
      const expectedResult = {
        name: 'App1',
        owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W',
      };
      const queryProjection = {
        projection: {
          _id: 0,
          name: 1,
          owner: 1,
        },
      };

      const findOneAndDeleteInDatabaseResponse = await dbHelper.findOneAndDeleteInDatabase(database, collection, query, queryProjection);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(findOneAndDeleteInDatabaseResponse).to.not.be.null;
      expect(findOneAndDeleteInDatabaseResponse).to.eql(expectedResult);
      expect(findInDatabaseResult).to.be.empty;
    });
  });

  describe('removeDocumentsFromCollection tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should delete documents matching the query', async () => {
      const query = { name: 'App1' };

      const removeDocumentsFromCollectionResponse = await dbHelper.removeDocumentsFromCollection(database, collection, query);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(removeDocumentsFromCollectionResponse.acknowledged).to.eql(true);
      expect(removeDocumentsFromCollectionResponse.deletedCount).to.eql(2);
      expect(findInDatabaseResult).to.be.empty;
    });

    it('should delete all documents from the collection', async () => {
      const query = {};

      const removeDocumentsFromCollectionResponse = await dbHelper.removeDocumentsFromCollection(database, collection, query);
      const findInDatabaseResult = await dbHelper.findInDatabase(database, collection, query);

      expect(removeDocumentsFromCollectionResponse.acknowledged).to.eql(true);
      expect(removeDocumentsFromCollectionResponse.deletedCount).to.eql(4);
      expect(findInDatabaseResult).to.be.empty;
    });

    it('should delete nothing if query is not matched', async () => {
      const query = { name: 'test1234' };

      const removeDocumentsFromCollectionResponse = await dbHelper.removeDocumentsFromCollection(database, collection, query);

      expect(removeDocumentsFromCollectionResponse.acknowledged).to.eql(true);
      expect(removeDocumentsFromCollectionResponse.deletedCount).to.eql(0);
    });
  });

  describe('collectionStats tests', () => {
    let database;
    let collection;
    beforeEach(async () => {
      await dbHelper.initiateDB();
      const db = dbHelper.databaseConnection();
      database = db.db(config.database.appsglobal.database);
      collection = config.database.appsglobal.collections.appsInformation;

      try {
        await database.collection(collection).drop();
      } catch (err) {
        console.log('Collection not found.');
      }

      await database.collection(collection).insertMany(testInsert);
    });

    it('should return collection statistics', async () => {
      const collectionStatsResponse = await dbHelper.collectionStats(database, collection);

      expect(collectionStatsResponse.count).to.eql(4);
      expect(collectionStatsResponse.ns).to.eql('globalzelappstest.zelappsinformation');
      expect(collectionStatsResponse.avgObjSize).to.eql(105);
    });

    it('should return empty if collection is empty', async () => {
      const collectionStatsResponse = await dbHelper.collectionStats(database, 'test1234');

      expect(collectionStatsResponse.count).to.eql(0);
      expect(collectionStatsResponse.ns).to.eql('globalzelappstest.test1234');
      expect(collectionStatsResponse.avgObjSize).to.be.undefined;
    });
  });

  describe('the maintenance and quick clients', () => {
    afterEach(async () => {
      sinon.restore();
      await dbHelper.closeDbConnection();
    });

    const client = (name) => ({ close: sinon.stub().resolves(), db: sinon.stub().callsFake((database) => ({ databaseName: database, client: name })) });

    it('are connected beside the main client, each bounded by its own configured call timeout', async () => {
      await dbHelper.closeDbConnection();
      const main = client('main');
      const maintenance = client('maintenance');
      const quick = client('quick');
      const connect = sinon.stub(MongoClient, 'connect');
      connect.onFirstCall().resolves(main);
      connect.onSecondCall().resolves(maintenance);
      connect.onThirdCall().resolves(quick);

      await dbHelper.initiateDB();

      const { callTimeoutMs, maintenanceCallTimeoutMs, quickCallTimeoutMs } = config.database;
      expect(new Set([callTimeoutMs, maintenanceCallTimeoutMs, quickCallTimeoutMs]).size, 'clients sharing one bound prove nothing').to.equal(3);
      expect(connect.firstCall.args[1]).to.include({ maxPoolSize: 100, socketTimeoutMS: callTimeoutMs, waitQueueTimeoutMS: callTimeoutMs });
      expect(connect.secondCall.args[1]).to.include({ socketTimeoutMS: maintenanceCallTimeoutMs, waitQueueTimeoutMS: maintenanceCallTimeoutMs });
      expect(connect.thirdCall.args[1]).to.include({
        serverSelectionTimeoutMS: quickCallTimeoutMs,
        connectTimeoutMS: quickCallTimeoutMs,
        socketTimeoutMS: quickCallTimeoutMs,
        waitQueueTimeoutMS: quickCallTimeoutMs,
      });
      expect(connect.thirdCall.args[1]).to.not.have.property('timeoutMS');
      expect(dbHelper.databaseConnection()).to.equal(main);
      expect(dbHelper.maintenanceConnection()).to.equal(maintenance);
      expect(dbHelper.quickConnection()).to.equal(quick);
      expect(dbHelper.onMaintenanceClient({ databaseName: 'globalzelappstest' })).to.deep.equal({ databaseName: 'globalzelappstest', client: 'maintenance' });
      expect(dbHelper.onQuickClient({ databaseName: 'zelfluxlocaltest' })).to.deep.equal({ databaseName: 'zelfluxlocaltest', client: 'quick' });
    });

    it('place a database on the main client while they are not connected', async () => {
      await dbHelper.closeDbConnection();
      const database = { databaseName: 'zelfluxlocaltest' };

      expect(dbHelper.onMaintenanceClient(database)).to.equal(database);
      expect(dbHelper.onQuickClient(database)).to.equal(database);
    });

    [['maintenance', 'onSecondCall'], ['quick', 'onThirdCall']].forEach(([which, refused]) => {
      it(`are connected with the main client or not at all: the ${which} client refused`, async () => {
        await dbHelper.closeDbConnection();
        const opened = [client('main'), client('maintenance')];
        const connect = sinon.stub(MongoClient, 'connect');
        connect.onFirstCall().resolves(opened[0]);
        connect.onSecondCall().resolves(opened[1]);
        connect[refused]().rejects(new Error('connection refused'));

        const error = await dbHelper.initiateDB().catch((caught) => caught);

        expect(error.message).to.equal('connection refused');
        const connected = refused === 'onSecondCall' ? 1 : 2;
        opened.slice(0, connected).forEach((c) => sinon.assert.calledOnce(c.close));
        expect(dbHelper.databaseConnection()).to.equal(null);
        expect(dbHelper.maintenanceConnection()).to.equal(null);
        expect(dbHelper.quickConnection()).to.equal(null);
      });
    });

    it('are closed with the main client', async () => {
      await dbHelper.closeDbConnection();
      const clients = [client('main'), client('maintenance'), client('quick')];
      const connect = sinon.stub(MongoClient, 'connect');
      clients.forEach((c, i) => connect.onCall(i).resolves(c));
      await dbHelper.initiateDB();

      await dbHelper.closeDbConnection();

      clients.forEach((c) => sinon.assert.calledOnce(c.close));
      expect(dbHelper.quickConnection()).to.equal(null);
    });
  });

  describe('repairNanInAppsMessagesDb', () => {
    const { appsglobal, daemon, local } = config.database;
    let messages;
    let hashes;
    let tracker;

    beforeEach(async () => {
      await dbHelper.initiateDB();
      const client = dbHelper.databaseConnection();
      messages = client.db(appsglobal.database).collection(appsglobal.collections.appsMessages);
      hashes = client.db(daemon.database).collection(daemon.collections.appsHashes);
      tracker = client.db(local.database).collection(local.collections.nodeStartupTracker);
      await messages.deleteMany({});
      await hashes.deleteMany({});
      await tracker.deleteMany({});
      await hashes.insertMany([{ hash: 'first', value: 5 }, { hash: 'later', value: 7 }]);
    });

    it('empties the cached registry answers once when it repairs a message, and not when none is broken', async () => {
      const clear = sinon.stub(apicache, 'clear');
      await messages.insertMany([{ hash: 'first', valueSat: NaN }, { hash: 'later', valueSat: NaN }]);

      await dbHelper.repairNanInAppsMessagesDb({ force: true });
      sinon.assert.calledOnceWithExactly(clear, REGISTRY_CACHE_GROUP);

      clear.resetHistory();
      await dbHelper.repairNanInAppsMessagesDb({ force: true });
      sinon.assert.notCalled(clear);
      clear.restore();
    });

    it('repairs once, and later calls do not scan again unless forced', async () => {
      await messages.insertOne({ hash: 'first', valueSat: NaN });

      await dbHelper.repairNanInAppsMessagesDb();
      expect((await messages.findOne({ hash: 'first' })).valueSat).to.equal(5);
      expect(await tracker.findOne({ _id: 'appsMessagesValueSatRepaired' })).to.not.equal(null);

      await messages.insertOne({ hash: 'later', valueSat: NaN });
      await dbHelper.repairNanInAppsMessagesDb();
      expect((await messages.findOne({ hash: 'later' })).valueSat).to.be.NaN;

      await dbHelper.repairNanInAppsMessagesDb({ force: true });
      expect((await messages.findOne({ hash: 'later' })).valueSat).to.equal(7);
    });

    it('leaves no marker when the repair fails', async () => {
      await messages.insertOne({ hash: 'first', valueSat: NaN });
      const globalDb = dbHelper.databaseConnection().db(appsglobal.database);
      // the repaired value is refused, so the repair's write fails
      await globalDb.command({ collMod: appsglobal.collections.appsMessages, validator: { valueSat: { $ne: 5 } } });
      try {
        const error = await dbHelper.repairNanInAppsMessagesDb().catch((caught) => caught);
        expect(error).to.be.an('error');
      } finally {
        await globalDb.command({ collMod: appsglobal.collections.appsMessages, validator: {} });
      }
      expect(await tracker.findOne({ _id: 'appsMessagesValueSatRepaired' })).to.equal(null);
    });
  });

  describe('rebuilding globalAppsInformation from the message log', () => {
    const { appsglobal, appslocal, daemon } = config.database;
    const scannedHeight = 3008000;
    let client;
    let appsGlobalDb;

    const message = (name, type, hash, height, expire, timestamp = height) => ({
      type, hash, height, timestamp, appSpecifications: { name, owner: '1KPKzyp9VyB9ouAA4spZ48x8g32sxLVK6W', expire },
    });

    beforeEach(async () => {
      await dbHelper.initiateDB();
      client = dbHelper.databaseConnection();
      appsGlobalDb = client.db(appsglobal.database);
      await appsGlobalDb.collection(appsglobal.collections.appsMessages).deleteMany({});
      // the indexes the rebuild relies on are its own to create
      await appsGlobalDb.collection(appsglobal.collections.appsMessages).dropIndexes();
      await appsGlobalDb.collection(appsglobal.collections.appsInformation).deleteMany({});
      await client.db(appslocal.database).collection(appslocal.collections.appsInformation).deleteMany({});
      await client.db(daemon.database).collection(daemon.collections.scannedHeight).deleteMany({});
      await client.db(daemon.database).collection(daemon.collections.scannedHeight).insertOne({ generalScannedHeight: scannedHeight });
      await appsGlobalDb.collection(appsglobal.collections.appsMessages).insertMany([
        // dragonwilds1790467903997: renewed 15 blocks after its cancellation ran out
        message('IncidentApp', 'fluxappregister', 'i1', 2985989, 20160),
        message('IncidentApp', 'fluxappupdate', 'i2', 3003260, 100),
        message('IncidentApp', 'fluxappupdate', 'i3', 3003310, 56),
        message('IncidentApp', 'fluxappupdate', 'i4', 3003381, 88072),
        // an ordinary app renewed in time
        message('RenewedApp', 'fluxappregister', 'r1', 2990000, 20000),
        message('RenewedApp', 'fluxappupdate', 'r2', 3005000, 88000),
        // an app that simply expired
        message('ExpiredApp', 'fluxappregister', 'e1', 2990000, 1000),
        // owncast: renewed 57 blocks late in 2022, renewed in time since
        message('LegacyApp', 'fluxappregister', 'l1', 1306201, 22000),
        message('LegacyApp', 'fluxappupdate', 'l2', 1328258, 22000),
        message('LegacyApp', 'fluxappupdate', 'l3', 2938092, 88000),
        // two updates paid in one block, the earlier-signed one stored first
        message('TiedApp', 'fluxappregister', 't1', 3000000, 88000),
        message('TiedApp', 'fluxappupdate', 'tz', 3005000, 88000, 10),
        message('TiedApp', 'fluxappupdate', 'ta', 3005000, 88000, 20),
      ]);
    });

    it('should hold the newest message of every app still in its term, a late renewal included', async () => {
      await dbHelper.reindexGlobalAppsInformation(
        appsGlobalDb,
        client.db(appslocal.database),
        appsglobal.collections.appsMessages,
        appsglobal.collections.appsInformation,
        appslocal.collections.appsInformation,
        scannedHeight,
        client.db(config.database.daemon.database),
      );

      const apps = await appsGlobalDb.collection(appsglobal.collections.appsInformation).find({}).toArray();
      expect(apps.map((a) => `${a.name}:${a.hash}`).sort()).to.deep.equal(['IncidentApp:i4', 'LegacyApp:l3', 'RenewedApp:r2', 'TiedApp:ta']);
    });

    it('does not report a registry valid when there is nothing to validate it against', async () => {
      await appsGlobalDb.collection(appsglobal.collections.appsMessages).deleteMany({});

      const result = await dbHelper.validateAppsInformation();

      expect(result.validated).to.equal(false);
      expect(result.reindexed).to.equal(false);
    });

    it('should judge the rebuilt collection as valid, not reindex it on every check', async () => {
      const first = await dbHelper.validateAppsInformation();
      expect(first.reindexed).to.equal(true);

      const second = await dbHelper.validateAppsInformation();
      expect(second.validated).to.equal(true);
      expect(second.reindexed).to.not.equal(true);
    });
  });

  // The payment facts appMessageChain.messagesThatCount is given, read from the payment records.
  describe('appMessagesThatCount', () => {
    const msg = (hash, owner, timestamp) => ({
      hash, type: 'fluxappregister', height: 5000, timestamp, appSpecifications: { name: 'contested', owner, expire: 1_000_000 },
    });
    // a daemon database whose payment records are `records`
    const daemonWith = (records) => ({ collection: () => ({ find: () => ({ toArray: async () => records }) }) });

    it('leaves out a message whose payment is not on the chain', async () => {
      const counted = await dbHelper.appMessagesThatCount(
        daemonWith([{ hash: 'reg', txIndex: 0 }, { hash: 'orphaned', notOnChain: true }]),
        [msg('reg', 'alice', 1), { ...msg('orphaned', 'alice', 2), type: 'fluxappupdate', height: 6000 }],
      );

      expect(counted.map((message) => message.hash)).to.deep.equal(['reg']);
    });

    it('places a block\'s registrations by their positions in the payment records', async () => {
      const counted = await dbHelper.appMessagesThatCount(
        daemonWith([{ hash: 'signed-first', txIndex: 7 }, { hash: 'signed-last', txIndex: 3 }]),
        [msg('signed-first', 'mallory', 1), msg('signed-last', 'alice', 9)],
      );

      expect(counted.map((message) => message.hash)).to.deep.equal(['signed-last']);
    });
  });
});
