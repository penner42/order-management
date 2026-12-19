"""Order schemas."""
from datetime import datetime
from decimal import Decimal
from app.schemas.common import TimestampsMixin
from pydantic import BaseModel, ConfigDict, Field, computed_field
from app.schemas.item import ItemRead
from app.schemas.payment_method import PaymentMethodRead
from app.schemas.store import StoreRead, StoreAccountRead
from app.schemas.buying_group import BuyingGroupSummary
from app.utils.invoices import invoice_pdf_path


class OrderPaymentMethodBase(BaseModel):
    payment_method_id: int
    amount: Decimal | None = None


class OrderPaymentMethodCreate(OrderPaymentMethodBase):
    pass


class OrderPaymentMethodRead(OrderPaymentMethodBase, TimestampsMixin):
    id: int
    order_id: int
    payment_method: PaymentMethodRead | None = None

    model_config = ConfigDict(from_attributes=True)


class OrderBase(BaseModel):
    status: str = "imported"  # imported | personal
    purchase_date: datetime | None = None
    notes: str | None = None
    buying_group_id: int | None = None
    order_discount: Decimal = Decimal("0")
    insurance_cost: Decimal = Decimal("0")


class OrderCreate(OrderBase):
    user_id: int | None = None
    store_id: int
    store_account_id: int | None = None
    store_order_number: str | None = None
    payment_methods: list[OrderPaymentMethodCreate] = []
    items: list["ItemCreateNested"] = []


class OrderUpdate(BaseModel):
    store_id: int | None = None
    store_account_id: int | None = None
    store_order_number: str | None = None
    status: str | None = None
    purchase_date: datetime | None = None
    notes: str | None = None
    buying_group_id: int | None = None
    order_discount: Decimal | None = None
    insurance_cost: Decimal | None = None
    payment_methods: list[OrderPaymentMethodCreate] | None = None


class TrackingRewardRead(BaseModel):
    id: int
    tracking_number: str
    amount: Decimal
    item_ids: list[int]
    shared_order_count: int


class OrderRead(OrderBase, TimestampsMixin):
    id: int
    sales_tax: Decimal | None = None
    user_id: int | None = None
    store_id: int
    store_account_id: int | None = None
    store_order_number: str | None = None
    imported_from_store: str | None = None
    store: StoreRead | None = None
    store_account: StoreAccountRead | None = None
    buying_group: BuyingGroupSummary | None = None
    items: list[ItemRead] = []
    tracking_rewards: list[TrackingRewardRead] = []
    order_payments: list[OrderPaymentMethodRead] = []
    has_best_buy_order_link: bool = False
    has_best_buy_details: bool = False
    # Internal: read from the ORM object, excluded from responses (has_invoice is exposed instead).
    invoice_pdf_path: str | None = Field(default=None, exclude=True)
    bfmr_order_tasks: list["BfmrOrderTaskRead"] = []
    bfmr_submitted_item_ids: list[int] = []

    @computed_field  # type: ignore[prop-decorator]
    @property
    def has_invoice(self) -> bool:
        return bool(self.invoice_pdf_path and invoice_pdf_path(self.invoice_pdf_path).is_file())

    model_config = ConfigDict(from_attributes=True)


class DuplicateAuditReview(BaseModel):
    item_ids: list[int] = Field(min_length=1, max_length=500)
    not_duplicate: bool = True


class DuplicateAuditFinding(BaseModel):
    cleared: bool = False
    item_ids: list[int]
    tracking_numbers: list[str]
    confidence: str
    reasons: list[str]


class OrderShipment(BaseModel):
    id: int
    tracking_number: str | None
    status: str | None


class OrderListPage(BaseModel):
    items: list[OrderRead]
    shipments_by_item: dict[int, OrderShipment]
    page: int
    per_page: int
    total: int
    pages: int
    # Distinct buying groups present in the current result set ignoring buying_group_id filter
    # (used by the UI to gray out BGs that have no matches for the other active filters).
    available_buying_group_ids: list[int] = []
    audit_findings: dict[int, list[DuplicateAuditFinding]] = {}


from app.schemas.bfmr_orders import BfmrOrderTaskRead  # noqa: E402
from app.schemas.item import ItemCreateNested  # noqa: E402
OrderCreate.model_rebuild()
OrderRead.model_rebuild()
