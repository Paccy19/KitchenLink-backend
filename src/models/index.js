const Vendor = require('./Vendor');
const Category = require('./Category');
const MenuItem = require('./MenuItem');
const MenuItemOption = require('./MenuItemOption');
const JobLock = require('./JobLock');
const Customer = require('./Customer');
const OtpCode = require('./OtpCode');
const WishlistItem = require('./WishlistItem');
const CartItem = require('./CartItem');
const Order = require('./Order');
const Payment = require('./Payment');
const Withdrawal = require('./Withdrawal');
const Driver = require('./Driver');
const Delivery = require('./Delivery');
const Notification = require('./Notification');
const Admin = require('./Admin');
const Complaint = require('./Complaint');
const AdminActionLog = require('./AdminActionLog');
const Commission = require('./Commission');
const PlatformAccount = require('./PlatformAccount');
const Transaction = require('./Transaction');
const PayoutDestination = require('./PayoutDestination');
const PlatformWithdrawal = require('./PlatformWithdrawal');
const ReconciliationCheck = require('./ReconciliationCheck');
const OwnerPayoutSettings = require('./OwnerPayoutSettings');
const DeliverySettings = require('./DeliverySettings');
const Refund = require('./Refund');
const VendorOffer = require('./VendorOffer');
const ChatConversation = require('./ChatConversation');
const ChatMessage = require('./ChatMessage');
const BankSettings = require('./BankSettings');
const ApprovalSettings = require('./ApprovalSettings');
const HeroAdvert = require('./HeroAdvert');
const DeliveryFeeSettings = require('./DeliveryFeeSettings');
const DispatchSettings = require('./DispatchSettings');
const OtpGuard = require('./OtpGuard');
const RevokedToken = require('./RevokedToken');
const SessionActivity = require('./SessionActivity');
const AuthSession = require('./AuthSession');
const BigEventDeliverySettings = require('./BigEventDeliverySettings');
const SpecialDeliveryRequest = require('./SpecialDeliveryRequest');
const TaxiDriver = require('./TaxiDriver');
const TaxiJourney = require('./TaxiJourney');
const TaxiBooking = require('./TaxiBooking');
const TaxiRideRequest = require('./TaxiRideRequest');
const TaxiReport = require('./TaxiReport');
const DeliveryQuotation = require('./DeliveryQuotation');
const Counter = require('./Counter');
const AdminLoginChallenge = require('./AdminLoginChallenge');
const Department = require('./Department');
const KitchenRole = require('./KitchenRole');
const KitchenStaff = require('./KitchenStaff');
const DiningTable = require('./DiningTable');
const TableSession = require('./TableSession');
const Invoice = require('./Invoice');
const InventoryItem = require('./InventoryItem');
const StockMovement = require('./StockMovement');
const Supplier = require('./Supplier');
const KitchenActivity = require('./KitchenActivity');
const KitchenReport = require('./KitchenReport');
const StaffNotification = require('./StaffNotification');
const ServiceRequest = require('./ServiceRequest');
const CashierSession = require('./CashierSession');
const Expense = require('./Expense');
const PurchaseOrder = require('./PurchaseOrder');
const Stocktake = require('./Stocktake');
const ProductReturn = require('./ProductReturn');
const KitchenCustomer = require('./KitchenCustomer');
const Feedback = require('./Feedback');
const Reservation = require('./Reservation');
const Promotion = require('./Promotion');
const StaffShift = require('./StaffShift');
const StaffAttendance = require('./StaffAttendance');
const WaitlistEntry = require('./WaitlistEntry');
const PackingTask = require('./PackingTask');
// Optional kitchen modules (KITCHEN_MODULES.md).
const KitchenModuleState = require('./KitchenModuleState');
const PlatformModuleSettings = require('./PlatformModuleSettings');
const Programme = require('./Programme');
const Cohort = require('./Cohort');
const ProgrammeApplication = require('./ProgrammeApplication');
const Participant = require('./Participant');
const ParticipantAttendance = require('./ParticipantAttendance');
const ProductCategory = require('./ProductCategory');
const Product = require('./Product');
const SavedReport = require('./SavedReport');
const VendorConsentRequest = require('./VendorConsentRequest');
const AccountIdentity = require('./AccountIdentity');
const NeighbourBlock = require('./NeighbourBlock');
const NeighbourReport = require('./NeighbourReport');
const NeighbourPost = require('./NeighbourPost');
const NeighbourPostComment = require('./NeighbourPostComment');
const NeighbourListing = require('./NeighbourListing');
const NeighbourBooking = require('./NeighbourBooking');
const NeighbourProvider = require('./NeighbourProvider');
const RentalVehicle = require('./RentalVehicle');
const ServiceCategory = require('./ServiceCategory');
const ServiceTemplate = require('./ServiceTemplate');
const ServiceCatalogSettings = require('./ServiceCatalogSettings');
const MarketCategory = require('./MarketCategory');
const MarketAttribute = require('./MarketAttribute');
const MarketCategoryRequest = require('./MarketCategoryRequest');
const WorkspaceMembership = require('./WorkspaceMembership');
const Host = require('./Host');
const HostPartnership = require('./HostPartnership');
const HostReferralCode = require('./HostReferralCode');
const HostEvent = require('./HostEvent');
const HostEarning = require('./HostEarning');
const HostWithdrawal = require('./HostWithdrawal');

module.exports = {
  KitchenModuleState,
  PlatformModuleSettings,
  Programme,
  Cohort,
  ProgrammeApplication,
  Participant,
  ParticipantAttendance,
  ProductCategory,
  Product,
  SavedReport,
  VendorConsentRequest,
  AccountIdentity,
  NeighbourBlock,
  NeighbourReport,
  NeighbourPost,
  NeighbourPostComment,
  NeighbourListing,
  NeighbourBooking,
  NeighbourProvider,
  RentalVehicle,
  ServiceCategory,
  ServiceTemplate,
  ServiceCatalogSettings,
  MarketCategory,
  MarketAttribute,
  MarketCategoryRequest,
  WorkspaceMembership,
  Host,
  HostPartnership,
  HostReferralCode,
  HostEvent,
  HostEarning,
  HostWithdrawal,
  Department,
  KitchenRole,
  KitchenStaff,
  DiningTable,
  TableSession,
  Invoice,
  InventoryItem,
  StockMovement,
  Supplier,
  KitchenActivity,
  KitchenReport,
  StaffNotification,
  ServiceRequest,
  CashierSession,
  Expense,
  PurchaseOrder,
  Stocktake,
  ProductReturn,
  KitchenCustomer,
  Feedback,
  Reservation,
  Promotion,
  StaffShift,
  StaffAttendance,
  WaitlistEntry,
  PackingTask,
  AdminLoginChallenge,
  BigEventDeliverySettings,
  SpecialDeliveryRequest,
  TaxiDriver,
  TaxiJourney,
  TaxiBooking,
  TaxiRideRequest,
  TaxiReport,
  DeliveryQuotation,
  Counter,
  VendorOffer,
  ChatConversation,
  ChatMessage,
  BankSettings,
  ApprovalSettings,
  HeroAdvert,
  DeliveryFeeSettings,
  DispatchSettings,
  OtpGuard,
  RevokedToken,
  SessionActivity,
  AuthSession,
  Vendor,
  Category,
  MenuItem,
  JobLock,
  MenuItemOption,
  Customer,
  OtpCode,
  WishlistItem,
  CartItem,
  Order,
  Payment,
  Withdrawal,
  Driver,
  Delivery,
  Notification,
  Admin,
  Complaint,
  AdminActionLog,
  Commission,
  PlatformAccount,
  Transaction,
  PayoutDestination,
  PlatformWithdrawal,
  ReconciliationCheck,
  OwnerPayoutSettings,
  DeliverySettings,
  Refund,
};
